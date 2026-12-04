import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, getTokenMetadata, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { formatRaw, tokens, WRAPPED_SOL, USDC } from './catalog.mjs';
import { loadTokenLabels } from './market.mjs';

const names = new Map(tokens.map(({ mint, name, symbol }) => [mint, { name, symbol }]));
names.set(WRAPPED_SOL, { name: 'Wrapped SOL', symbol: 'WSOL' });

export function inventoryFromAccounts(buyer, nativeBalance, groups) {
  const assets = [];
  if (nativeBalance > 0) {
    assets.push({ id: 'native-sol', mint: WRAPPED_SOL, symbol: 'SOL', name: 'Solana', decimals: 9,
      balance: String(nativeBalance), program: String(TOKEN_PROGRAM_ID), native: true, unavailable: null });
  }
  for (const { program, entries } of groups) {
    const byMint = new Map();
    for (const entry of entries) {
      const info = entry.account.data.parsed?.info;
      const decimals = info?.tokenAmount?.decimals;
      if (!info || info.owner !== String(buyer) || !Number.isInteger(decimals) || decimals < 0 || decimals > 18 || !/^\d+$/.test(info.tokenAmount?.amount)) continue;
      const amount = BigInt(info.tokenAmount.amount);
      if (!amount) continue;
      let row = byMint.get(info.mint);
      if (!row) {
        const mint = new PublicKey(info.mint);
        row = { id: info.mint, mint: info.mint, decimals: info.tokenAmount.decimals, program: String(program), native: false,
          associated: getAssociatedTokenAddressSync(mint, buyer, false, program), total: 0n, spendable: 0n };
        byMint.set(info.mint, row);
      }
      row.total += amount;
      if (entry.pubkey.equals(row.associated) && info.state === 'initialized') row.spendable = amount;
    }
    for (const { total, spendable, associated, ...asset } of byMint.values()) {
      assets.push({ ...asset, balance: String(spendable || total),
        unavailable: spendable ? null : 'This balance is frozen or outside your main token account.' });
    }
  }
  return assets;
}

export function addWalletValueEstimates(assets, referencePrices) {
  return assets.map((asset) => {
    const price = referencePrices.get(asset.id);
    if (!price || asset.unavailable) return asset;
    const estimatedWalletUsd = Number(formatRaw(asset.balance, asset.decimals)) * price;
    return Number.isFinite(estimatedWalletUsd) ? { ...asset, estimatedWalletUsd } : asset;
  });
}

export function createInventorySource(connection, coinGeckoKey) {
  const cached = new Map();
  return async (buyer) => {
    const id = String(buyer);
    const recent = cached.get(id);
    if (recent && Date.now() - recent.at < 25_000) return recent.pending;
    const pending = (async () => {
      const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
      const [native, ...accounts] = await Promise.all([connection.getBalance(buyer, 'confirmed'),
        ...programs.map((programId) => connection.getParsedTokenAccountsByOwner(buyer, { programId }, 'confirmed'))]);
      const assets = inventoryFromAccounts(buyer, native, programs.map((program, index) => ({ program, entries: accounts[index].value })));
      const unfamiliar = assets.filter((asset) => !asset.native && !names.has(asset.mint)).map(({ mint }) => mint);
      const labels = await loadTokenLabels(coinGeckoKey, unfamiliar.slice(0, 120));
      const metadataRequests = assets.filter(({ program }) => program === String(TOKEN_2022_PROGRAM_ID)).slice(0, 12);
      const onChain = await Promise.all(metadataRequests.map(async ({ mint }) => {
        try {
          const metadata = await getTokenMetadata(connection, new PublicKey(mint), 'confirmed');
          if (metadata?.name?.trim() && metadata?.symbol?.trim()) {
            return [mint, { name: metadata.name.trim().slice(0, 56), symbol: metadata.symbol.trim().slice(0, 18) }];
          }
        } catch { /* Keep the data-provider label if on-chain metadata cannot be decoded. */ }
        return [mint, null];
      }));
      const exactLabels = new Map(onChain);
      return assets.map((asset) => {
        if (asset.native) return asset;
        const short = `${asset.mint.slice(0, 4)}…${asset.mint.slice(-4)}`;
        return { ...asset, ...(names.get(asset.mint) ?? exactLabels.get(asset.mint) ?? labels.get(asset.mint) ?? { name: 'SPL token', symbol: short }) };
      }).sort((left, right) => {
        const priority = (asset) => asset.native ? 0 : asset.mint === USDC ? 1 : asset.unavailable ? 3 : 2;
        return priority(left) - priority(right) || left.symbol.localeCompare(right.symbol);
      });
    })().catch((error) => { cached.delete(id); throw error; });
    if (cached.size >= 100) cached.delete(cached.keys().next().value);
    cached.set(id, { at: Date.now(), pending });
    return pending;
  };
}
