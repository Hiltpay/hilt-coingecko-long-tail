import { createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import bs58 from 'bs58';
import {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction,
  TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import {
  ACCOUNT_SIZE, ASSOCIATED_TOKEN_PROGRAM_ID, ExtensionType, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction, createAssociatedTokenAccountInstruction, createCloseAccountInstruction, createSyncNativeInstruction,
  calculateFee, createTransferCheckedInstruction, getAssociatedTokenAddressSync, getEpochFee, getExtensionTypes, getMint, getTransferFeeConfig, unpackAccount,
} from '@solana/spl-token';
import { formatRaw, USDC, WRAPPED_SOL } from './catalog.mjs';
import { initialInput, maximumInput, routeFits, SLIPPAGE_BPS } from './market.mjs';

const usdc = new PublicKey(USDC);
const memo = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const jupiter = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
const ed25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');
const routePrograms = new Set([jupiter, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID].map(String));
const passiveExtensions = new Set(['MetadataPointer', 'TokenMetadata', 'GroupPointer', 'GroupMemberPointer', 'TokenGroup', 'TokenGroupMember']
  .map((name) => ExtensionType[name]).filter(Number.isInteger));
const maxSolCosts = 10_000_000n;
const maxTokenAmount = (1n << 64n) - 1n;

export class CheckoutError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function simulationFailure(result, token) {
  const error = JSON.stringify(result.err ?? null);
  const logs = result.logs ?? [];
  const trace = `${error}\n${logs.join('\n')}`;
  let message = 'Solana could not simulate this route. Refresh the quote or choose another token.';
  if (/InsufficientFundsForFee|insufficient lamports|attempt to debit an account but found no record of a prior credit/i.test(trace)) {
    message = 'The paying wallet does not have enough SOL for the network fee or a required token account deposit.';
  } else if (/InsufficientFundsForRent|insufficient funds for rent/i.test(trace)) {
    message = 'The paying wallet does not have enough SOL for a required token account deposit.';
  } else if (/InstructionError.*(ComputationalBudgetExceeded|ProgramFailedToComplete)|exceeded CUs meter/i.test(trace)) {
    message = 'This route exceeded the transaction compute limit. Choose another token or refresh for a different route.';
  } else if (/BlockhashNotFound|blockhash not found/i.test(trace)) {
    message = 'The quote expired before Solana could simulate it. Request a fresh quote.';
  } else if (/SlippageToleranceExceeded|slippage tolerance exceeded|slippage exceeded/i.test(trace)) {
    message = 'The swap price moved before checkout could verify it. Request a fresh quote.';
  } else if (/insufficient funds/i.test(trace)) {
    message = `The swap could not use the available ${token.symbol} balance. Check the selected wallet and request a fresh quote.`;
  } else if (!result.err) {
    message = 'The Solana node did not return the balance evidence needed to approve the quote. Refresh the quote.';
  }
  const failure = new CheckoutError(message, 422);
  failure.diagnostic = { error: result.err, failedPrograms: logs.filter((line) => /^Program \S+ failed:/.test(line)), unitsConsumed: result.unitsConsumed };
  return failure;
}

export function parseBuyer(value, merchant) {
  let buyer;
  try {
    if (typeof value !== 'string') throw new Error();
    buyer = new PublicKey(value);
  } catch { throw new CheckoutError('Connect a valid Solana wallet.'); }
  if (!PublicKey.isOnCurve(buyer.toBytes()) || (merchant && buyer.equals(merchant))) {
    throw new CheckoutError('Connect a signing wallet different from the merchant wallet.');
  }
  return buyer;
}

async function getRoute({ buyer, input, token, key, market, transferFee }) {
  const params = new URLSearchParams({
    inputMint: token.mint, outputMint: USDC, amount: String(input), taker: String(buyer),
    slippageBps: String(SLIPPAGE_BPS), maxAccounts: '48',
  });
  if (token.native) params.set('wrapAndUnwrapSol', 'false');
  const response = await fetch(`https://api.jup.ag/swap/v2/build?${params}`, {
    headers: key ? { 'x-api-key': key } : undefined, signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 400 || response.status === 404) throw new CheckoutError('A usable swap route was not found. Try USDC.', 422);
  if (!response.ok) throw new CheckoutError('The swap provider is temporarily unavailable. Try USDC.', 502);
  const route = await response.json();
  if (route.inputMint !== token.mint || route.outputMint !== USDC || route.swapMode !== 'ExactIn' || route.inAmount !== String(input) ||
      !/^\d+$/.test(route.outAmount) || !/^\d+$/.test(route.otherAmountThreshold) || !route.swapInstruction) {
    throw new CheckoutError('The swap provider returned an unexpected route.', 502);
  }
  if (market.poolAddress || transferFee) {
    const firstHops = route.routePlan?.filter(({ swapInfo }) => swapInfo?.inputMint === token.mint) ?? [];
    if (firstHops.length !== 1 || (market.poolAddress && firstHops[0].swapInfo.ammKey !== market.poolAddress)) {
      throw new CheckoutError('Checkout could not verify this route against the token’s liquidity and transfer fee. Try another token.', 422);
    }
  }
  return route;
}

export function grossInputForNet(net, transferFee) {
  if (!transferFee || net <= 0n) return net;
  let lower = net;
  let upper = net + transferFee.maximumFee;
  if (upper > maxTokenAmount) upper = maxTokenAmount;
  if (upper - calculateFee(transferFee, upper) < net) return null;
  while (lower < upper) {
    const mid = (lower + upper) / 2n;
    if (mid - calculateFee(transferFee, mid) < net) lower = mid + 1n;
    else upper = mid;
  }
  return lower;
}

async function quoteRoute(inputOptions) {
  const { token, market, payableUsd, requiredOutput, transferFee } = inputOptions;
  const maximum = grossInputForNet(maximumInput(token, market, payableUsd), transferFee);
  let input = grossInputForNet(initialInput(token, market, payableUsd), transferFee);
  if (input === null || maximum === null || input > maximum) throw new CheckoutError('The token transfer fee makes this checkout unquotable.', 422);
  let route = await getRoute({ ...inputOptions, input });
  let minimumOutput = BigInt(route.otherAmountThreshold);
  if (minimumOutput > 0n && minimumOutput < requiredOutput) {
    const orderBuffer = requiredOutput / 1_000n;
    const buffer = orderBuffer > 2_500n ? 2_500n : orderBuffer;
    const adjusted = (input * (requiredOutput + buffer) + minimumOutput - 1n) / minimumOutput;
    if (adjusted <= maximum) {
      input = adjusted;
      route = await getRoute({ ...inputOptions, input });
      minimumOutput = BigInt(route.otherAmountThreshold);
    }
  }
  const taxFeeOnInput = transferFee ? calculateFee(transferFee, input) : 0n;
  if (!routeFits({ token, market, payableUsd, input: input - taxFeeOnInput, minimumOutput, requiredOutput })) {
    throw new CheckoutError('This route could not cover the USDC price within the CoinGecko price limit. Try USDC.', 422);
  }
  return { route, input, minimumOutput, taxFeeOnInput };
}

function toInstruction(value) {
  return new TransactionInstruction({
    programId: new PublicKey(value.programId),
    keys: value.accounts.map(({ pubkey, isSigner, isWritable }) => ({ pubkey: new PublicKey(pubkey), isSigner, isWritable })),
    data: Buffer.from(value.data, 'base64'),
  });
}

function tokenAmount(address, account, owner, mint, program = TOKEN_PROGRAM_ID) {
  if (!account) return 0n;
  const parsed = unpackAccount(address, account, program);
  if (!parsed.owner.equals(owner) || !parsed.mint.equals(mint)) throw new CheckoutError('A token account did not match the checkout.');
  return parsed.amount;
}

function simulationAccount(value) {
  return value && { ...value, owner: new PublicKey(value.owner), data: Buffer.from(value.data[0], 'base64') };
}

async function nativeDirectRoute({ buyer, buyerUsdc, merchantUsdc, inputAccount, requiredOutput, maximum, key }) {
  const headers = key ? { 'x-api-key': key } : {};
  const params = new URLSearchParams({ inputMint: WRAPPED_SOL, outputMint: USDC, amount: String(requiredOutput),
    slippageBps: String(SLIPPAGE_BPS), swapMode: 'ExactOut', instructionVersion: 'V2', onlyDirectRoutes: 'true' });
  const quoted = await fetch(`https://api.jup.ag/swap/v1/quote?${params}`, { headers, signal: AbortSignal.timeout(9_000) });
  if (!quoted.ok) return null;
  const quote = await quoted.json();
  if (quote.swapMode !== 'ExactOut' || quote.outputMint !== USDC || quote.inputMint !== WRAPPED_SOL || quote.outAmount !== String(requiredOutput) ||
      !/^\d+$/.test(quote.inAmount) || !/^\d+$/.test(quote.otherAmountThreshold)) return null;
  const input = BigInt(quote.otherAmountThreshold);
  if (input <= 0n || BigInt(quote.inAmount) > input || input > maximum) return null;
  const built = await fetch('https://api.jup.ag/swap/v1/swap-instructions', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(9_000),
    body: JSON.stringify({ userPublicKey: String(buyer), quoteResponse: quote, useSharedAccounts: false,
      wrapAndUnwrapSol: false, destinationTokenAccount: String(merchantUsdc) }),
  });
  if (!built.ok) return null;
  const route = await built.json();
  const accountsPreparedByCheckout = new Set([inputAccount, buyerUsdc, merchantUsdc].map(String));
  if (!route.swapInstruction || route.swapInstruction.programId !== String(jupiter) || route.cleanupInstruction || route.tokenLedgerInstruction ||
      route.otherInstructions?.length || (route.setupInstructions ?? []).some((item) =>
        item.programId !== String(ASSOCIATED_TOKEN_PROGRAM_ID) || !accountsPreparedByCheckout.has(item.accounts[1]?.pubkey))) return null;
  const swap = toInstruction(route.swapInstruction);
  // The router lists both its default output ATA and the explicit destination. Use the initialized merchant USDC account for both.
  for (const key of swap.keys) if (key.pubkey.equals(buyerUsdc)) key.pubkey = merchantUsdc;
  if (![inputAccount, merchantUsdc].every((address) => swap.keys.some((key) => key.isWritable && key.pubkey.equals(address)))) return null;
  return { swap, input, lookupAddresses: route.addressLookupTableAddresses ?? [] };
}

async function buildNativeDirectPayment({ connection, buyer, merchant, buyerUsdc, merchantUsdc, inputAccount, inputMint,
  merchantAccount, token, market, payableUsd, requiredOutput, jupiterKey, reference }) {
  const direct = await nativeDirectRoute({ buyer, buyerUsdc, merchantUsdc, inputAccount, requiredOutput,
    maximum: maximumInput(token, market, payableUsd), key: jupiterKey });
  if (!direct) return null;
  const { input } = direct;
  const [block, lookups, solBefore, deposit] = await Promise.all([
    connection.getLatestBlockhash('confirmed'), Promise.all(direct.lookupAddresses.map(async (address) => {
      const { value } = await connection.getAddressLookupTable(new PublicKey(address));
      if (!value) throw new CheckoutError('Could not load the swap account table.', 502);
      return value;
    })), connection.getBalance(buyer, 'confirmed'), connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE, 'confirmed'),
  ]);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
    createAssociatedTokenAccountInstruction(buyer, inputAccount, buyer, inputMint),
    SystemProgram.transfer({ fromPubkey: buyer, toPubkey: inputAccount, lamports: input }), createSyncNativeInstruction(inputAccount),
    direct.swap, createCloseAccountInstruction(inputAccount, buyer, buyer),
    new TransactionInstruction({ programId: memo, keys: [], data: Buffer.from(`hilt-long-tail:${reference}`) }),
  ];
  const message = new TransactionMessage({ payerKey: buyer, recentBlockhash: block.blockhash, instructions }).compileToV0Message(lookups);
  if (message.header.numRequiredSignatures !== 1) return null;
  const transaction = new VersionedTransaction(message);
  let serialized;
  try { serialized = transaction.serialize(); } catch { return null; }
  if (serialized.length > 1232) return null;
  const { value: fee } = await connection.getFeeForMessage(message, 'confirmed');
  if (fee === null) throw simulationFailure({ err: 'BlockhashNotFound' }, token);
  const needed = input + BigInt(deposit) + BigInt(fee);
  if (BigInt(solBefore) < needed) {
    throw new CheckoutError(`This wallet needs ${formatRaw(needed, 9)} SOL to start the swap, including a temporary account deposit of ${formatRaw(deposit, 9)} SOL.`, 422);
  }
  const { value } = await connection.simulateTransaction(transaction, { commitment: 'confirmed', sigVerify: false,
    accounts: { encoding: 'base64', addresses: [merchantUsdc, inputAccount, buyer].map(String) } });
  if (value.err || !value.accounts?.[0] || !value.accounts?.[2]) throw simulationFailure(value, token);
  const credit = tokenAmount(merchantUsdc, simulationAccount(value.accounts[0]), merchant, usdc) - tokenAmount(merchantUsdc, merchantAccount, merchant, usdc);
  const debit = BigInt(solBefore - value.accounts[2].lamports - fee);
  if (credit !== requiredOutput || (value.accounts[1]?.lamports ?? 0) !== 0 || debit <= 0n || debit > input) {
    throw new CheckoutError('Solana could not prove the exact USDC payout and the return of the temporary account deposit.', 422);
  }
  return { serialized: Buffer.from(serialized).toString('base64'), message: Buffer.from(message.serialize()), ...block,
    buyer, merchant, input, inputAccount, buyerUsdc, merchantUsdc, inputMint, native: true, directOutput: true, requiredOutput,
    solCost: BigInt(fee), temporaryDeposit: BigInt(deposit) };
}

function proveAmounts({ buyer, merchant, inputMint, inputProgram, native, input, requiredOutput, minimumOutput, accountKeys, before, after }) {
  const [buyerAccount, merchantAccount, inputAccount] = accountKeys;
  const amount = (accounts, index, owner, mint, program) => tokenAmount(accountKeys[index], accounts[index], owner, mint, program);
  const merchantCredit = amount(after, 1, merchant, usdc) - amount(before, 1, merchant, usdc);
  const buyerUsdcDelta = amount(after, 0, buyer, usdc) - amount(before, 0, buyer, usdc);
  const inputDebit = inputAccount ? amount(before, 2, buyer, inputMint, inputProgram) - amount(after, 2, buyer, inputMint, inputProgram) : -buyerUsdcDelta;
  if (!buyerAccount || !merchantAccount || merchantCredit !== requiredOutput || inputDebit !== (native ? 0n : input) ||
      (inputAccount && buyerUsdcDelta + requiredOutput < minimumOutput)) {
    throw new CheckoutError('Simulation could not prove the exact merchant payout and buyer debit. Refresh the quote.', 422);
  }
}

export async function buildPayment({ connection, buyer, merchant, token, market, payableUsd, requiredOutput, jupiterKey, reference }) {
  const swap = token.mint !== USDC;
  const native = Boolean(token.native);
  const inputMint = new PublicKey(token.mint);
  const inputProgram = token.program ? new PublicKey(token.program) : TOKEN_PROGRAM_ID;
  let transferFee;
  if (inputProgram.equals(TOKEN_2022_PROGRAM_ID)) {
    const mint = await getMint(connection, inputMint, 'confirmed', inputProgram);
    if (getExtensionTypes(mint.tlvData).some((extension) => extension !== ExtensionType.TransferFeeConfig && !passiveExtensions.has(extension))) {
      throw new CheckoutError('This token uses a transfer feature the checkout cannot verify. Choose another token.', 422);
    }
    const config = getTransferFeeConfig(mint);
    if (config) {
      const { epoch } = await connection.getEpochInfo('confirmed');
      const current = getEpochFee(config, BigInt(epoch));
      if (current.transferFeeBasisPoints > 0 && current.maximumFee > 0n) transferFee = current;
    }
  }
  const buyerUsdc = getAssociatedTokenAddressSync(usdc, buyer);
  const merchantUsdc = getAssociatedTokenAddressSync(usdc, merchant);
  const inputAccount = swap ? getAssociatedTokenAddressSync(inputMint, buyer, false, inputProgram) : null;
  const accountKeys = [buyerUsdc, merchantUsdc, ...(inputAccount ? [inputAccount] : [])];
  const accounts = await connection.getMultipleAccountsInfo(accountKeys, 'confirmed');
  if (native) {
    const [buyerAccount, merchantAccount, wrappedAccount] = accounts;
    if (!buyerAccount && merchantAccount && !wrappedAccount) {
      const direct = await buildNativeDirectPayment({ connection, buyer, merchant, buyerUsdc, merchantUsdc, inputAccount, inputMint,
        merchantAccount, token, market, payableUsd, requiredOutput, jupiterKey, reference });
      if (direct) return direct;
    }
  }
  const { route, input, minimumOutput, taxFeeOnInput } = swap
    ? await quoteRoute({ buyer, token, market, payableUsd, requiredOutput, transferFee, key: jupiterKey })
    : { route: null, input: requiredOutput, minimumOutput: requiredOutput };
  const swapInstructions = route ? [...(route.setupInstructions ?? []), route.swapInstruction,
    ...[route.cleanupInstruction].filter(Boolean), ...(route.otherInstructions ?? [])].map(toInstruction) : [];
  if (swapInstructions.some((instruction) => !routePrograms.has(String(instruction.programId)))) {
    throw new CheckoutError('The route needs instructions this checkout does not support. Try USDC.', 422);
  }
  const lookupAddresses = Object.keys(route?.addressesByLookupTableAddress ?? {});
  const [block, lookups, solBefore] = await Promise.all([
    connection.getLatestBlockhash('confirmed'),
    Promise.all(lookupAddresses.map(async (address) => {
      const { value } = await connection.getAddressLookupTable(new PublicKey(address));
      if (!(value instanceof AddressLookupTableAccount)) throw new CheckoutError('Could not load the swap account table.', 502);
      return value;
    })), connection.getBalance(buyer, 'confirmed'),
  ]);
  const balance = native ? BigInt(solBefore) : swap ? tokenAmount(inputAccount, accounts[2], buyer, inputMint, inputProgram) : tokenAmount(buyerUsdc, accounts[0], buyer, usdc);
  if (balance < input) throw new CheckoutError(`Your wallet does not have enough ${token.symbol}.`, 422);
  const wrapSol = native ? [
    createAssociatedTokenAccountIdempotentInstruction(buyer, inputAccount, buyer, inputMint),
    SystemProgram.transfer({ fromPubkey: buyer, toPubkey: inputAccount, lamports: input }),
    createSyncNativeInstruction(inputAccount),
  ] : [];
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: swap ? 600_000 : 80_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
    ...wrapSol, ...swapInstructions,
    createAssociatedTokenAccountIdempotentInstruction(buyer, merchantUsdc, merchant, usdc),
    createTransferCheckedInstruction(buyerUsdc, usdc, merchantUsdc, buyer, requiredOutput, 6),
    new TransactionInstruction({ programId: memo, keys: [], data: Buffer.from(`hilt-long-tail:${reference}`) }),
  ];
  const message = new TransactionMessage({ payerKey: buyer, recentBlockhash: block.blockhash, instructions }).compileToV0Message(lookups);
  if (message.header.numRequiredSignatures !== 1) throw new CheckoutError('The route requested another signer.', 422);
  const missingAccounts = Number(swap && !accounts[0]) + Number(!accounts[1]) + Number(native && !accounts[2]);
  let accountDeposit = 0n;
  if (missingAccounts) {
    const [rent, { value: fee }] = await Promise.all([
      connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE, 'confirmed'), connection.getFeeForMessage(message, 'confirmed'),
    ]);
    accountDeposit = BigInt(rent) * BigInt(missingAccounts);
    const solForSwap = native ? input : 0n;
    const requiredSol = accountDeposit + solForSwap + BigInt(fee ?? 0);
    if (BigInt(solBefore) < requiredSol) {
      const failure = new CheckoutError(`This wallet needs ${formatRaw(requiredSol, 9)} SOL for this payment, including ${formatRaw(accountDeposit, 9)} SOL in token account deposits.`, 422);
      failure.diagnostic = { solForSwap: String(solForSwap), deposit: String(accountDeposit), networkFee: String(fee ?? 0), shortfall: String(requiredSol - BigInt(solBefore)) };
      throw failure;
    }
  }
  const transaction = new VersionedTransaction(message);
  let serialized;
  try { serialized = transaction.serialize(); } catch { throw new CheckoutError('This route is too large for checkout. Try USDC.', 422); }
  if (serialized.length > 1232) throw new CheckoutError('This route is too large for checkout. Try USDC.', 422);
  const { value } = await connection.simulateTransaction(transaction, {
    commitment: 'confirmed', sigVerify: false, ...(transferFee && { innerInstructions: true }),
    accounts: { encoding: 'base64', addresses: [...accountKeys, buyer].map(String) },
  });
  if (value.err || !value.accounts || !value.accounts.at(-1)) {
    throw simulationFailure(value, token);
  }
  proveAmounts({ buyer, merchant, inputMint, inputProgram, native, input, requiredOutput, minimumOutput, accountKeys, before: accounts,
    after: value.accounts.slice(0, accountKeys.length).map(simulationAccount) });
  if (transferFee) {
    const transfers = (value.innerInstructions ?? []).flatMap(({ instructions }) => instructions).filter(({ parsed, programId }) =>
      String(programId) === String(inputProgram) && /^transfer/i.test(parsed?.type ?? '') && parsed?.info?.source === String(inputAccount));
    const details = transfers[0]?.parsed.info;
    if (transfers.length !== 1 || String(details?.tokenAmount?.amount ?? details?.amount) !== String(input)) {
      throw new CheckoutError('Solana could not prove the taxed input transfer for this quote.', 422);
    }
  }
  const solCost = BigInt(solBefore - value.accounts.at(-1).lamports) - (native ? input : 0n);
  if (solCost < 0n || solCost > maxSolCosts) throw new CheckoutError('The route requested an unexpected SOL balance change.', 422);
  return { serialized: Buffer.from(serialized).toString('base64'), message: Buffer.from(message.serialize()), ...block,
    buyer, merchant, input, inputAccount, buyerUsdc, merchantUsdc, inputMint, native, requiredOutput, minimumOutput, solCost,
    taxFeeOnInput, taxBps: transferFee?.transferFeeBasisPoints, accountDeposit: accountDeposit <= solCost ? accountDeposit : 0n };
}

export function readSignedPayment(value, payment) {
  let signed;
  try {
    if (typeof value !== 'string' || value.length > 1700) throw new Error();
    signed = VersionedTransaction.deserialize(Buffer.from(value, 'base64'));
  } catch { throw new CheckoutError('The wallet did not return a valid signed payment.'); }
  const message = Buffer.from(signed.message.serialize());
  if (message.length !== payment.message.length || !timingSafeEqual(message, payment.message)) {
    throw new CheckoutError('The signed transaction differs from the reviewed payment.');
  }
  const key = createPublicKey({ key: Buffer.concat([ed25519Prefix, payment.buyer.toBuffer()]), format: 'der', type: 'spki' });
  if (signed.signatures.length !== 1 || !verify(null, message, key, signed.signatures[0])) {
    throw new CheckoutError('The connected wallet did not sign this payment.');
  }
  return { bytes: signed.serialize(), signature: bs58.encode(signed.signatures[0]) };
}

export function confirmPayment(transaction, payment) {
  const { meta } = transaction;
  const message = Buffer.from(transaction.transaction.message.serialize());
  if (!meta || meta.err || message.length !== payment.message.length || !timingSafeEqual(message, payment.message)) return false;
  const keys = transaction.transaction.message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
  function amount(entries, address, mint, owner) {
    const value = entries?.find((entry) => keys.get(entry.accountIndex)?.equals(address));
    return value?.mint === String(mint) && value.owner === String(owner) ? BigInt(value.uiTokenAmount.amount) : 0n;
  }
  const delta = (address, mint, owner) => amount(meta.postTokenBalances, address, mint, owner) - amount(meta.preTokenBalances, address, mint, owner);
  const merchantCredit = delta(payment.merchantUsdc, usdc, payment.merchant);
  if (payment.directOutput) {
    const debit = settledNativeInput(meta);
    return merchantCredit === payment.requiredOutput && debit > 0n && debit <= payment.input &&
      meta.fee <= Number(payment.solCost) && delta(payment.inputAccount, payment.inputMint, payment.buyer) === 0n;
  }
  const buyerUsdcDelta = delta(payment.buyerUsdc, usdc, payment.buyer);
  const inputDebit = payment.inputAccount ? -delta(payment.inputAccount, payment.inputMint, payment.buyer) : -buyerUsdcDelta;
  if (payment.native) {
    if (!Number.isSafeInteger(meta.preBalances?.[0]) || !Number.isSafeInteger(meta.postBalances?.[0])) return false;
    const debit = BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]);
    if (debit < payment.input || debit > payment.input + payment.solCost) return false;
  }
  return merchantCredit === payment.requiredOutput && inputDebit === (payment.native ? 0n : payment.input) &&
    (!payment.inputAccount || buyerUsdcDelta + payment.requiredOutput >= payment.minimumOutput);
}

export function settledNativeInput(meta) {
  if (![meta.preBalances?.[0], meta.postBalances?.[0], meta.fee].every(Number.isSafeInteger)) return 0n;
  return BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]) - BigInt(meta.fee);
}
