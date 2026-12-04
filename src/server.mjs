import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Connection, PublicKey } from '@solana/web3.js';
import { formatRaw, product as catalogProduct, tokens, USDC } from './catalog.mjs';
import { createMarketSource, initialInput, loadWalletPrices, marketReason, samples } from './market.mjs';
import { buildPayment, CheckoutError, confirmPayment, parseBuyer, readSignedPayment, settledNativeInput } from './solana.mjs';
import { addWalletValueEstimates, createInventorySource } from './inventory.mjs';

const coinGeckoKey = process.env.COINGECKO_API_KEY?.trim();
const jupiterKey = process.env.JUPITER_API_KEY?.trim();
const merchant = process.env.MERCHANT_WALLET ? new PublicKey(process.env.MERCHANT_WALLET.trim()) : null;
const enabled = process.env.ENABLE_LIVE_PAYMENTS === 'true';
const walletEstimates = process.env.ENABLE_WALLET_MARKET_DATA === 'true';
if (enabled && (!coinGeckoKey || !merchant)) {
  throw new Error('Live payments require COINGECKO_API_KEY and MERCHANT_WALLET.');
}
if (merchant && !PublicKey.isOnCurve(merchant.toBytes())) throw new Error('Set MERCHANT_WALLET to a Solana signing wallet address.');

const port = Number(process.env.PORT || 4317);
const host = process.env.HOST || '127.0.0.1';
const publicUrl = process.env.PUBLIC_URL?.trim();
const shareUrl = publicUrl ? new URL(publicUrl) : null;
if (shareUrl && (shareUrl.protocol !== 'https:' || shareUrl.username || shareUrl.password ||
    shareUrl.search || shareUrl.hash || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(shareUrl.pathname))) {
  throw new Error('PUBLIC_URL must be an HTTPS checkout URL ending in a slash.');
}
const shareMetadata = shareUrl ? [
  `<link rel="canonical" href="${shareUrl.href}">`,
  `<meta property="og:url" content="${shareUrl.href}">`,
  `<meta property="og:image" content="${new URL('social.png', shareUrl).href}">`,
  '<meta property="og:image:width" content="1200">',
  '<meta property="og:image:height" content="630">',
  '<meta property="og:image:alt" content="Hilt Direct Checkout with CoinGecko-powered quotes and USDC settlement.">',
  `<meta name="twitter:image" content="${new URL('social.png', shareUrl).href}">`,
].join('\n  ') : '';
const marketSource = createMarketSource(coinGeckoKey);
const connection = enabled ? new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed') : null;
const loadAssets = createInventorySource(connection, coinGeckoKey);
const priceSetting = process.env.CHECKOUT_PRICE_USDC?.trim() || '25';
if (!/^\d{1,6}(\.\d{1,2})?$/.test(priceSetting) || Number(priceSetting) <= 0) {
  throw new Error('Set CHECKOUT_PRICE_USDC to a positive amount with up to two decimal places.');
}
const [dollars, cents = ''] = priceSetting.split('.');
const requiredOutput = BigInt(dollars) * 1_000_000n + BigInt(cents.padEnd(2, '0')) * 10_000n;
const product = { ...catalogProduct, priceRaw: String(requiredOutput) };
const dueUsd = Number(requiredOutput) / 1e6;
const attempts = new Map();
const reviewing = new Set();
const maxAttempts = 500;
const cleanupTime = 60 * 60 * 1000;

const assets = new Map(await Promise.all([
  ['/', '../public/index.html', 'text/html; charset=utf-8'],
  ['/icon.png', '../public/hilt-icon-48.png', 'image/png'],
  ['/Logo.png', '../public/Logo.png', 'image/png'],
  ['/hilt-icon-48.png', '../public/hilt-icon-48.png', 'image/png'],
  ['/android-chrome-192x192.png', '../public/android-chrome-192x192.png', 'image/png'],
  ['/apple-touch-icon.png', '../public/apple-touch-icon.png', 'image/png'],
  ['/social.png', '../public/social.png', 'image/png'],
  ['/checkout.css', '../public/checkout.css', 'text/css; charset=utf-8'],
  ['/checkout.js', '../dist/checkout.js', 'text/javascript; charset=utf-8'],
].map(async ([path, file, type]) => [path, { type, data: await readFile(new URL(file, import.meta.url)) }])));
const home = assets.get('/');
home.data = home.data.toString('utf8').replace('<!-- SHARE_METADATA -->', shareMetadata);

function send(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}

async function requestData(req) {
  if (!req.headers['content-type']?.startsWith('application/json') || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new CheckoutError('Send the request from checkout.', 415);
  }
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 5500) throw new CheckoutError('The request is too large.', 413);
  }
  try {
    const value = JSON.parse(data);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new CheckoutError('The request was not valid JSON.'); }
}

async function getMarket(requested) {
  try { return await marketSource(requested); } catch { return null; }
}

function getAttempt(id) {
  const attempt = attempts.get(id);
  if (!attempt) throw new CheckoutError('This checkout review is no longer available.', 404);
  return attempt;
}

function clearOldAttempts() {
  const cutoff = Date.now() - cleanupTime;
  for (const [id, attempt] of attempts) if (attempt.createdAt < cutoff) attempts.delete(id);
}

async function checkoutInfo(includePractice) {
  const market = includePractice ? await getMarket() : null;
  return {
    enabled, merchant: merchant?.toBase58() ?? null, product,
    liveSource: market ? 'coinGecko' : coinGeckoKey ? includePractice ? 'unavailable' : 'configured' : 'unconfigured',
    tokens: tokens.map((token) => ({ ...token, sample: samples[token.symbol],
      market: market?.[token.mint] ?? null,
      reason: token.mint === USDC ? null : marketReason(market?.[token.mint], dueUsd),
    })),
  };
}

async function prepare({ asset, symbol, wallet, practice }) {
  if (typeof practice !== 'boolean') throw new CheckoutError('Select a payment token.');
  if (!practice && !enabled) throw new CheckoutError('Live payments are disabled on this instance.', 422);
  clearOldAttempts();
  if (attempts.size >= maxAttempts) throw new CheckoutError('Checkout is busy. Try again later.', 503);
  const buyer = practice ? null : parseBuyer(wallet, merchant);
  const buyerAddress = buyer?.toBase58();
  if (buyerAddress && reviewing.has(buyerAddress)) throw new CheckoutError('Checkout is already preparing a review for this wallet.', 409);
  if (buyerAddress) reviewing.add(buyerAddress);
  try {
    if (buyerAddress) {
      const previous = [...attempts.values()].findLast((attempt) => attempt.payment?.buyer.toBase58() === buyerAddress);
      if (previous && ['pending', 'review'].includes((await status(previous)).state)) {
        throw new CheckoutError('Your previous live review is still active. Reuse it or wait for it to expire.', 409);
      }
    }
    const token = practice ? tokens.find((entry) => entry.symbol === symbol) : (await loadAssets(buyer)).find((entry) => entry.id === asset);
    if (!token) throw new CheckoutError('Select a token held by your connected wallet.');
    if (token.unavailable) throw new CheckoutError(token.unavailable, 422);
    return await createQuote({ buyer, practice, token });
  } finally {
    reviewing.delete(buyerAddress);
  }
}

async function createQuote({ buyer, practice, token }) {
  const { symbol } = token;
  const reference = randomUUID();
  const liveMarket = token.mint === USDC ? null : await getMarket(practice ? undefined : [token]);
  const sample = practice && token.mint !== USDC && !liveMarket;
  const market = sample ? { ...samples[symbol], checkedAt: Date.now() } : liveMarket?.[token.mint];
  if (token.mint !== USDC) {
    const reason = marketReason(market, dueUsd);
    if (reason) throw new CheckoutError(`${reason} Try USDC.`, 422);
  }
  const payment = practice ? null : await buildPayment({
    connection, buyer, merchant, token, market, payableUsd: dueUsd, requiredOutput, jupiterKey, reference,
  });
  const input = payment?.input ?? (token.mint === USDC ? requiredOutput : initialInput(token, market, dueUsd));
  const expiresAt = Date.now() + 45_000;
  const attempt = { reference, practice, token, payment, input, expiresAt, createdAt: Date.now() };
  attempts.set(reference, attempt);
  return { reference, practice, sample, expiresAt, symbol, mint: token.native ? null : token.mint, amount: formatRaw(input, token.decimals),
    transaction: payment?.serialized ?? null, solCost: payment ? formatRaw(payment.solCost - (payment.accountDeposit ?? 0n), 9) : null,
    accountDeposit: payment?.accountDeposit ? formatRaw(payment.accountDeposit, 9) : null,
    inputIsMaximum: Boolean(payment?.directOutput), temporaryDeposit: payment?.temporaryDeposit ? formatRaw(payment.temporaryDeposit, 9) : null,
    tokenTax: payment?.taxFeeOnInput ? { amount: formatRaw(payment.taxFeeOnInput, token.decimals), bps: payment.taxBps } : null,
    expectedSurplus: payment && !payment.directOutput && token.mint !== USDC ? formatRaw(payment.minimumOutput - requiredOutput, 6) : null,
    merchant: merchant?.toBase58() ?? null, price: market?.price ?? null, depth: market?.depth ?? null, poolReference: Boolean(market?.poolAddress),
  };
}

function receipt(attempt, paid = attempt.input) {
  return { state: 'paid', reference: attempt.reference, practice: attempt.practice, symbol: attempt.token.symbol,
    amount: formatRaw(paid, attempt.token.decimals), received: formatRaw(requiredOutput, 6),
    signature: attempt.signature ?? null, merchant: attempt.payment?.merchant.toBase58() ?? null };
}

async function status(attempt) {
  if (attempt.result) return attempt.result;
  if (attempt.practice) return { state: Date.now() > attempt.expiresAt ? 'expired' : 'review' };
  if (attempt.signature) {
    const transaction = await connection.getTransaction(attempt.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    if (transaction) {
      attempt.result = confirmPayment(transaction, attempt.payment)
        ? receipt(attempt, attempt.payment.directOutput ? settledNativeInput(transaction.meta) : attempt.input)
        : { state: 'failed', signature: attempt.signature };
      return attempt.result;
    }
  }
  if (Date.now() > attempt.expiresAt) {
    const height = await connection.getBlockHeight('finalized');
    if (height > attempt.payment.lastValidBlockHeight) return { state: 'expired', signature: attempt.signature ?? null };
  }
  return { state: attempt.signature ? 'pending' : 'review', signature: attempt.signature ?? null };
}

async function submit({ reference, signedTransaction }) {
  const attempt = getAttempt(reference);
  if (attempt.result) return attempt.result;
  if (attempt.practice) {
    if (Date.now() > attempt.expiresAt) throw new CheckoutError('The practice review expired. Get a new quote.', 409);
    attempt.result = receipt(attempt);
    return attempt.result;
  }
  if (attempt.signature) return status(attempt);
  if (Date.now() > attempt.expiresAt) throw new CheckoutError('The quote expired. Wait for this review to clear before preparing another.', 409);
  const signed = readSignedPayment(signedTransaction, attempt.payment);
  attempt.signature = signed.signature;
  try {
    await connection.sendRawTransaction(signed.bytes, { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2 });
  } catch {
    // Check this exact signature even if the RPC response was lost after relaying it.
  }
  return status(attempt);
}

function cancel(reference) {
  const attempt = getAttempt(reference);
  if (attempt.signature) throw new CheckoutError('This payment has already been sent. Check its status first.', 409);
  attempt.result ??= { state: 'cancelled' };
  return attempt.result;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const asset = assets.get(path);
    if (req.method === 'GET' && asset) return send(res, 200, asset.data, asset.type);
    if (req.method === 'GET' && path === '/api/checkout') {
      return send(res, 200, await checkoutInfo(!enabled || url.searchParams.get('practice') === '1'));
    }
    if (req.method === 'POST' && path === '/api/assets') {
      if (!enabled) throw new CheckoutError('Live payments are disabled on this instance.', 422);
      const { wallet } = await requestData(req);
      const buyer = parseBuyer(wallet);
      if (!walletEstimates) return send(res, 200, { assets: await loadAssets(buyer) });
      const [owned, prices] = await Promise.all([loadAssets(buyer), loadWalletPrices(coinGeckoKey, buyer)]);
      return send(res, 200, { assets: addWalletValueEstimates(owned, prices) });
    }
    if (req.method === 'POST' && path === '/api/quote') return send(res, 200, await prepare(await requestData(req)));
    if (req.method === 'POST' && path === '/api/pay') return send(res, 200, await submit(await requestData(req)));
    if (req.method === 'POST' && path === '/api/cancel') return send(res, 200, cancel((await requestData(req)).reference));
    if (req.method === 'POST' && path === '/api/status') return send(res, 200, await status(getAttempt((await requestData(req)).reference)));
    return send(res, 404, { error: 'Not found.' });
  } catch (error) {
    return send(res, error instanceof CheckoutError ? error.status : 502,
      { error: error instanceof CheckoutError ? error.message : 'Checkout could not reach a payment service. Try again.' });
  }
});

server.listen(port, host, () => console.log(`Hilt checkout at http://${host}:${port} (${enabled ? 'mainnet enabled' : 'practice mode'})`));
