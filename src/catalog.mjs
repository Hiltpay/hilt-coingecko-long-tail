export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';

export const tokens = [
  { symbol: 'BONK', name: 'Bonk', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  { symbol: 'WIF', name: 'dogwifhat', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
  { symbol: 'USDC', name: 'USD Coin', mint: USDC, decimals: 6 },
];

export const product = { name: 'Community Cap', collection: 'Solana Community Merch', priceRaw: '25000000' };

export function formatRaw(raw, decimals) {
  const digits = String(raw).padStart(decimals + 1, '0');
  const split = digits.length - decimals;
  const fraction = digits.slice(split).replace(/0+$/, '');
  return fraction ? `${digits.slice(0, split)}.${fraction}` : digits.slice(0, split);
}
