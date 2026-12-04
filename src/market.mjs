import { tokens, USDC, WRAPPED_SOL } from './catalog.mjs';

export const SLIPPAGE_BPS = 50;
const MAX_PREMIUM = 0.02;
const MAX_SALE_SHARE = 0.0025;
const MAX_PRICE_AGE_MS = 120_000;
const MAX_FUTURE_SKEW_MS = 15_000;
const BASE = 'https://pro-api.coingecko.com/api/v3';
const MAX_RAW = (1n << 64n) - 1n;

export const samples = {
  BONK: { price: 0.000008, depth: 3_240_000 },
  WIF: { price: 0.27, depth: 1_180_000 },
  USDC: { price: 1, depth: null },
};

export function marketReason(market, payableUsd, now = Date.now()) {
  if (!market || !Number.isFinite(market.price) || market.price <= 0 ||
      !Number.isFinite(market.checkedAt) || now - market.checkedAt > MAX_PRICE_AGE_MS) {
    return 'A recent CoinGecko price is unavailable.';
  }
  if (!Number.isFinite(market.depth) || market.depth < payableUsd / MAX_SALE_SHARE) {
    return 'Tracked pools are too shallow for this purchase.';
  }
  return null;
}

function isFresh(timestamp, now) {
  const age = now - timestamp;
  return Number.isFinite(timestamp) && timestamp > 0 && age >= -MAX_FUTURE_SKEW_MS && age <= MAX_PRICE_AGE_MS;
}

export function initialInput(token, market, payableUsd) {
  const raw = Math.ceil(payableUsd * 1.009 / market.price * 10 ** token.decimals);
  return raw >= Number(MAX_RAW) ? MAX_RAW : BigInt(raw);
}

export function maximumInput(token, market, payableUsd) {
  const raw = Math.floor(payableUsd * (1 + MAX_PREMIUM) / market.price * 10 ** token.decimals);
  return raw >= Number(MAX_RAW) ? MAX_RAW : BigInt(raw);
}

export function routeFits({ token, market, payableUsd, input, minimumOutput, requiredOutput }) {
  return input > 0n && input <= maximumInput(token, market, payableUsd) && minimumOutput >= requiredOutput;
}

export function createMarketSource(key, fetcher = fetch) {
  const cache = new Map();
  const inFlight = new Map();

  async function read(path) {
    const response = await fetcher(`${BASE}${path}`, {
      headers: { 'x-cg-pro-api-key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(9_000),
    });
    if (!response.ok) throw new Error(`CoinGecko returned ${response.status}`);
    return response.json();
  }

  async function load(swappable) {
    const addresses = swappable.map(({ mint }) => mint).join(',');
    const pricesRequest = read(`/onchain/simple/networks/solana/token_price/${addresses}`);
    const depthRequests = swappable.map(async ({ mint }) => {
      try {
        const pools = await read(`/onchain/networks/solana/tokens/${mint}/pools?page=1&sort=h24_volume_usd_liquidity_desc`);
        const topPools = pools.data?.slice(0, 3) ?? [];
        const reserves = topPools.map((pool) => Number(pool.attributes?.reserve_in_usd));
        const depth = reserves.filter((value) => Number.isFinite(value) && value > 0).reduce((sum, value) => sum + value, 0) || null;
        const pool = topPools[0];
        const matches = (side) => pool?.relationships?.[`${side}_token`]?.data?.id === `solana_${mint}`;
        const price = Number(matches('base') ? pool.attributes.base_token_price_usd : matches('quote') ? pool.attributes.quote_token_price_usd : null);
        const reference = Number.isFinite(price) && price > 0 && typeof pool?.attributes?.address === 'string' && reserves[0] > 0
          ? { price, depth: reserves[0], checkedAt: Date.now(), poolAddress: pool.attributes.address } : null;
        return [mint, { depth, reference }];
      } catch {
        return [mint, {}];
      }
    });
    const [pricesResponse, poolDepth] = await Promise.all([pricesRequest, Promise.all(depthRequests)]);
    const prices = pricesResponse.data?.attributes?.token_prices ?? {};
    const lastTrades = pricesResponse.data?.attributes?.last_trade_timestamp ?? {};
    const poolsByMint = Object.fromEntries(poolDepth);
    const markets = await Promise.all(swappable.map(async ({ mint }) => {
      let price = Number(prices[mint]);
      let tradedAt = Number(lastTrades[mint]) * 1000;
      if (Number.isFinite(price) && price > 0 && !isFresh(tradedAt, Date.now())) {
        try {
          const { data } = await read(`/onchain/networks/solana/tokens/${mint}/trades`);
          const now = Date.now();
          tradedAt = (data ?? []).reduce((latest, { attributes }) => {
            const timestamp = Date.parse(attributes?.block_timestamp);
            return !attributes?.is_anomalous && isFresh(timestamp, now) ? Math.max(latest, timestamp) : latest;
          }, 0);
        } catch { tradedAt = 0; }
      }
      if (mint === WRAPPED_SOL && !isFresh(tradedAt, Date.now())) {
        try {
          const { solana } = await read('/simple/price?ids=solana&vs_currencies=usd&include_last_updated_at=true');
          const timestamp = Number(solana?.last_updated_at) * 1000;
          const exchangePrice = Number(solana?.usd);
          if (Number.isFinite(exchangePrice) && exchangePrice > 0 && isFresh(timestamp, Date.now())) {
            price = exchangePrice;
            tradedAt = timestamp;
          }
        } catch { /* A missing reference keeps this asset unavailable. */ }
      }
      const checkedAt = Date.now();
      const fresh = isFresh(tradedAt, checkedAt);
      const pools = poolsByMint[mint];
      if (!fresh && mint !== WRAPPED_SOL && pools.reference) return [mint, pools.reference];
      return [mint, { price: fresh && Number.isFinite(price) ? price : null, depth: pools.depth ?? null,
        checkedAt: fresh ? Math.min(checkedAt, tradedAt) : null }];
    }));
    return Object.fromEntries(markets);
  }

  return async (requested = tokens) => {
    if (!key) return null;
    const swappable = requested.filter(({ mint }) => mint !== USDC);
    if (!swappable.length) return {};
    const id = swappable.map(({ mint }) => mint).sort().join(',');
    const current = cache.get(id);
    if (current && Date.now() - current.at < 25_000) return current.data;
    if (!inFlight.has(id)) {
      inFlight.set(id, load(swappable).then((data) => {
        if (cache.size >= 150) cache.delete(cache.keys().next().value);
        cache.set(id, { at: Date.now(), data });
        return data;
      }).finally(() => { inFlight.delete(id); }));
    }
    return inFlight.get(id);
  };
}

export async function loadWalletPrices(key, buyer, fetcher = fetch) {
  const prices = new Map();
  if (!key) return prices;
  const address = String(buyer);
  try {
    const response = await fetcher(`${BASE}/onchain/wallets/${encodeURIComponent(address)}/balances?networks=solana&per_page=100`, {
      headers: { 'x-cg-pro-api-key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) return prices;
    const { data } = await response.json();
    const wallet = data?.attributes;
    if (wallet?.wallet_address !== address || !Array.isArray(wallet.balances)) return prices;
    for (const row of wallet.balances) {
      if (row?.network !== 'solana' || typeof row.price_usd !== 'string') continue;
      const price = Number(row.price_usd);
      if (price <= 0 || !Number.isFinite(price)) continue;
      if (row.token_type === 'native') prices.set('native-sol', price);
      if (row.token_type === 'spl' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.address ?? '')) prices.set(row.address, price);
    }
  } catch { /* Wallet estimates are optional to checkout. */ }
  return prices;
}

export async function loadTokenLabels(key, mints) {
  if (!key || !mints.length) return new Map();
  const groups = [];
  for (let index = 0; index < mints.length; index += 30) groups.push(mints.slice(index, index + 30));
  const results = new Map();
  for (let index = 0; index < groups.length; index += 4) {
    await Promise.all(groups.slice(index, index + 4).map(async (group) => {
      try {
        const response = await fetch(`${BASE}/onchain/networks/solana/tokens/multi/${group.join(',')}`, {
          headers: { 'x-cg-pro-api-key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(3500),
        });
        if (!response.ok) return;
        const { data } = await response.json();
        for (const { attributes } of data ?? []) {
          const { address, name, symbol } = attributes ?? {};
          if (group.includes(address) && typeof name === 'string' && typeof symbol === 'string' && symbol.trim()) {
            results.set(address, { name: name.trim().slice(0, 56), symbol: symbol.trim().slice(0, 18) });
          }
        }
      } catch { /* Unlabelled assets can still be identified by mint. */ }
    }));
  }
  return results;
}
