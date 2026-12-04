import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { calculateFee, getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { formatRaw, tokens, USDC, WRAPPED_SOL } from '../src/catalog.mjs';
import { addWalletValueEstimates, inventoryFromAccounts } from '../src/inventory.mjs';
import { createMarketSource, loadWalletPrices, marketReason, routeFits } from '../src/market.mjs';
import { confirmPayment, grossInputForNet, readSignedPayment, settledNativeInput, simulationFailure } from '../src/solana.mjs';

test('taxed input covers the net amount with Token-2022 rounding and the mint cap', () => {
  const fee = { transferFeeBasisPoints: 1_000, maximumFee: 100_000n, epoch: 1n };
  const gross = grossInputForNet(100n, fee);
  assert.equal(gross, 112n);
  assert.equal(gross - calculateFee(fee, gross), 100n);
  assert.equal(grossInputForNet(100n, { ...fee, maximumFee: 3n }), 103n);
  assert.equal(grossInputForNet((1n << 64n) - 1n, fee), null);
});

test('simulation errors distinguish a SOL account deposit, a stale quote, and a token shortfall', () => {
  const token = { symbol: 'BONK' };
  assert.match(simulationFailure({ err: { InsufficientFundsForRent: { account_index: 0 } } }, token).message, /account deposit/);
  assert.match(simulationFailure({ err: 'BlockhashNotFound' }, token).message, /expired/);
  assert.match(simulationFailure({ err: { InstructionError: [5, { Custom: 1 }] }, logs: ['Program log: Error: insufficient funds'] }, token).message, /BONK balance/);
  assert.match(simulationFailure({ err: null }, token).message, /balance evidence/);
});

test('decimal formatting preserves whole units, smallest units, and trailing zeroes', () => {
  assert.equal(formatRaw(25000000n, 6), '25');
  assert.equal(formatRaw(1n, 6), '0.000001');
  assert.equal(formatRaw(210n, 0), '210');
  assert.equal(formatRaw(0n, 6), '0');
});

test('a memecoin needs fresh pricing, liquidity and enough minimum USDC within the market cap', () => {
  const token = tokens.find((entry) => entry.symbol === 'WIF');
  const now = Date.now();
  const market = { price: 0.25, depth: 2_000_000, checkedAt: now };
  assert.equal(marketReason(market, 25, now), null);
  assert.match(marketReason({ ...market, checkedAt: now - 121000 }, 25, now), /recent/);
  assert.match(marketReason({ ...market, depth: 9_999 }, 25, now), /shallow/);
  assert.equal(marketReason({ ...market, depth: 500 }, 1, now), null);
  const quote = { token, market, payableUsd: 25, input: 101_000_000n, minimumOutput: 25_000_000n, requiredOutput: 25_000_000n };
  assert.equal(routeFits(quote), true);
  assert.equal(routeFits({ ...quote, minimumOutput: 24_999_999n }), false);
  assert.equal(routeFits({ ...quote, input: 103_000_000n }), false);
});

test('CoinGecko responses determine eligibility and market cache avoids duplicate calls', async () => {
  const calls = [];
  const response = (data) => ({ ok: true, json: async () => data });
  const now = Math.floor(Date.now() / 1000);
  const [{ mint: bonk }, { mint: wif }] = tokens;
  const source = createMarketSource('fixture-key', async (url, options) => {
    assert.equal(options.headers['x-cg-pro-api-key'], 'fixture-key');
    calls.push(url);
    if (url.includes('token_price')) return response({ data: { attributes: {
      token_prices: { [bonk]: '0.000008', [wif]: '0.27' },
    } } });
    if (url.endsWith('/trades')) {
      const genuineTradeTime = new Date((url.includes(bonk) ? now : now - 600) * 1000).toISOString();
      return response({ data: [
        { attributes: { block_timestamp: new Date(now * 1000).toISOString(), is_anomalous: true } },
        { attributes: { block_timestamp: genuineTradeTime, is_anomalous: false } },
      ] });
    }
    return response({ data: [500_000, 250_000, 100_000, 200].map((reserve) => ({ attributes: { reserve_in_usd: String(reserve) } })) });
  });
  const [market, sameMarket] = await Promise.all([source(), source()]);
  assert.equal(market, sameMarket);
  assert.equal((await source())[bonk].depth, 850_000);
  assert.equal(marketReason(market[bonk], 25), null);
  assert.match(marketReason(market[wif], 25), /recent/);
  assert.equal(calls.length, 5);
});

test('wallet inventory shows owned positive balances by mint outside the demo catalog', () => {
  const buyer = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const otherMint = Keypair.generate().publicKey;
  const zeroMint = Keypair.generate().publicKey;
  const makeRow = (address, program, amount, state = 'initialized') => ({
    pubkey: getAssociatedTokenAddressSync(address, buyer, false, program),
    account: { data: { parsed: { info: { mint: String(address), owner: String(buyer), state, tokenAmount: { amount, decimals: 6 } } } } },
  });
  const groups = [{ program: TOKEN_PROGRAM_ID, entries: [makeRow(mint, TOKEN_PROGRAM_ID, '10203040'), makeRow(zeroMint, TOKEN_PROGRAM_ID, '0')] },
    { program: TOKEN_2022_PROGRAM_ID, entries: [makeRow(otherMint, TOKEN_2022_PROGRAM_ID, '2000000', 'frozen')] }];
  const result = inventoryFromAccounts(buyer, 70_000_000, groups);
  assert.deepEqual(result.map(({ id }) => id), ['native-sol', String(mint), String(otherMint)]);
  assert.equal(result[1].balance, '10203040');
  assert.equal(result[1].unavailable, null);
  assert.match(result[2].unavailable, /frozen/);
});

test('wallet prices estimate only RPC-spendable balances and never substitute indexed holdings', async () => {
  const buyer = Keypair.generate().publicKey.toBase58();
  const frozen = tokens[0].mint;
  const row = (address, price_usd, fields = {}) => ({ network: 'solana', token_type: 'spl', address, price_usd,
    balance_raw: '999999999999', ...fields });
  const results = [row(USDC, '1'), row(WRAPPED_SOL, '80', { token_type: 'native' }), row(WRAPPED_SOL, '79'),
    row(frozen, '0.001'), row(USDC, '20', { network: 'base' })];
  const prices = await loadWalletPrices('fixture', buyer, async (url) => {
    assert.equal(new URL(url).searchParams.get('networks'), 'solana');
    return { ok: true, json: async () => ({ data: { attributes: { wallet_address: buyer, balances: results } } }) };
  });
  const assets = [{ id: USDC, decimals: 6, balance: '500000' }, { id: 'native-sol', decimals: 9, balance: '1000000000' },
    { id: WRAPPED_SOL, decimals: 9, balance: '1000000000' }, { id: frozen, decimals: 5, balance: '10000000', unavailable: 'Frozen' }];
  const estimates = addWalletValueEstimates(assets, prices);
  assert.deepEqual(estimates.map(({ estimatedWalletUsd }) => estimatedWalletUsd), [0.5, 80, 79, undefined]);
  assert.deepEqual(estimates.map(({ balance }) => balance), assets.map(({ balance }) => balance));
  const unavailable = await loadWalletPrices('fixture', buyer, async () => { throw new Error('unavailable'); });
  assert.deepEqual(addWalletValueEstimates(assets, unavailable), assets);
});

test('an arbitrary wallet mint gets its own CoinGecko data instead of catalog data', async () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    const data = url.includes('token_price')
      ? { attributes: { token_prices: { [mint]: '0.5' }, last_trade_timestamp: { [mint]: Math.floor(Date.now() / 1000) } } }
      : [{ attributes: { reserve_in_usd: '350000' } }];
    return { ok: true, json: async () => ({ data }) };
  };
  const market = await createMarketSource('fixture', fetcher)([{ mint, symbol: 'USDC', decimals: 6 }]);
  assert.equal(market[mint].price, 0.5);
  assert.equal(marketReason(market[mint], 1), null);
  assert.ok(calls.every((url) => url.includes(mint)));
});

test('SOL uses CoinGecko aggregate pricing when the pool trade is stale and liquidity is available', async () => {
  const fetcher = async (url) => ({ ok: true, json: async () => {
    if (url.includes('/simple/price?')) return { solana: { usd: 73.83, last_updated_at: Math.floor(Date.now() / 1000) } };
    if (url.includes('token_price')) return { data: { attributes: { token_prices: { [WRAPPED_SOL]: '80' } } } };
    if (url.endsWith('/trades')) return { data: [] };
    return { data: [{ attributes: { reserve_in_usd: '1000000' } }] };
  } });
  const market = (await createMarketSource('fixture', fetcher)([{ mint: WRAPPED_SOL }]))[WRAPPED_SOL];
  assert.equal(market.price, 73.83);
  assert.equal(marketReason(market, 0.01), null);
});

test('a pool fallback binds its price and reserves to the actual input mint', async () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const response = async (url) => ({ ok: true, json: async () => {
    if (url.includes('token_price')) return { data: { attributes: {} } };
    return { data: [{ attributes: { address: 'pool-address', reserve_in_usd: '50000', quote_token_price_usd: '0.0002' },
      relationships: { quote_token: { data: { id: `solana_${mint}` } } } }] };
  } });
  const market = (await createMarketSource('fixture', response)([{ mint }]))[mint];
  assert.equal(market.poolAddress, 'pool-address');
  assert.equal(market.price, 0.0002);
  assert.equal(market.depth, 50_000);
});

function paymentFixture() {
  const buyerSigner = Keypair.generate();
  const buyer = buyerSigner.publicKey;
  const merchant = Keypair.generate().publicKey;
  const buyerUsdc = Keypair.generate().publicKey;
  const merchantUsdc = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const makeMessage = (lamports) => new TransactionMessage({ payerKey: buyer, recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: buyer, toPubkey: buyerUsdc, lamports }),
      SystemProgram.transfer({ fromPubkey: buyer, toPubkey: merchantUsdc, lamports })],
  }).compileToV0Message();
  const transaction = new VersionedTransaction(makeMessage(1));
  transaction.sign([buyerSigner]);
  return { transaction, makeMessage, buyerSigner, payment: { buyer, merchant, buyerUsdc, merchantUsdc, inputAccount: null,
    inputMint: new PublicKey(USDC), input: 25_000_000n, requiredOutput: 25_000_000n, message: Buffer.from(transaction.message.serialize()) } };
}

test('the wallet signature must bind to the exact reviewed message', () => {
  const { transaction, makeMessage, buyerSigner, payment } = paymentFixture();
  const asBase64 = (tx) => Buffer.from(tx.serialize()).toString('base64');
  assert.ok(readSignedPayment(asBase64(transaction), payment).signature);
  const changed = new VersionedTransaction(makeMessage(2));
  changed.sign([buyerSigner]);
  assert.throws(() => readSignedPayment(asBase64(changed), payment), /differs/);
  assert.throws(() => readSignedPayment(asBase64(new VersionedTransaction(transaction.message)), payment), /did not sign/);
});

test('confirmation binds the receipt to the exact USDC token and merchant credit', () => {
  const { transaction, payment } = paymentFixture();
  const balance = (account, owner, amount) => ({ accountIndex: transaction.message.staticAccountKeys.findIndex((key) => key.equals(account)),
    owner: String(owner), mint: USDC, uiTokenAmount: { amount: String(amount) } });
  const buyerBefore = balance(payment.buyerUsdc, payment.buyer, 30_000_000n);
  const buyerAfter = balance(payment.buyerUsdc, payment.buyer, 5_000_000n);
  const merchantAfter = balance(payment.merchantUsdc, payment.merchant, 25_000_000n);
  const evidence = { transaction, meta: { err: null, preTokenBalances: [buyerBefore], postTokenBalances: [buyerAfter, merchantAfter] } };
  assert.equal(confirmPayment(evidence, payment), true);
  assert.equal(confirmPayment({ ...evidence, meta: { ...evidence.meta, postTokenBalances: [buyerAfter,
    balance(payment.merchantUsdc, payment.merchant, 24_999_999n)] } }, payment), false);
  assert.equal(confirmPayment({ ...evidence, meta: { ...evidence.meta, err: { InstructionError: [1, 'Custom'] } } }, payment), false);
});

test('native direct payout verifies the exact merchant credit and limits the buyer debit', () => {
  const { transaction, payment } = paymentFixture();
  Object.assign(payment, { directOutput: true, native: true, input: 137_000n, solCost: 11_000n, requiredOutput: 10_000n,
    inputAccount: Keypair.generate().publicKey });
  const accountIndex = transaction.message.staticAccountKeys.findIndex((key) => key.equals(payment.merchantUsdc));
  const balances = [{ accountIndex, owner: String(payment.merchant), mint: USDC, uiTokenAmount: { amount: '10000' } }];
  const meta = { err: null, fee: 11_000, preBalances: [2_359_949], postBalances: [2_213_949], postTokenBalances: balances };
  assert.equal(settledNativeInput(meta), 135_000n);
  assert.equal(confirmPayment({ transaction, meta }, payment), true);
  assert.equal(confirmPayment({ transaction, meta: { ...meta, postBalances: [2_210_949] } }, payment), false);
  assert.equal(confirmPayment({ transaction, meta: { ...meta, postTokenBalances: [] } }, payment), false);
});
