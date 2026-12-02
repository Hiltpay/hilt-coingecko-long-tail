import { getWallets } from '@wallet-standard/app';
import { VersionedTransaction } from '@solana/web3.js';

const registry = getWallets();
const chain = 'solana:mainnet';

export function installedWallets() {
  const compatible = new Map();
  for (const wallet of registry.get()) {
    const connect = wallet.features['standard:connect'];
    const signer = wallet.features['solana:signTransaction'];
    if (!wallet.chains.includes(chain) || !connect || !signer?.supportedTransactionVersions?.includes(0)) continue;
    compatible.set(wallet.name, {
      name: wallet.name,
      async connect() {
        const { accounts } = await connect.connect();
        const account = accounts.find((item) => item.chains.includes(chain) && item.features.includes('solana:signTransaction'));
        if (!account) throw new Error('No Solana mainnet signing account was returned from the wallet.');
        return {
          address: account.address,
          async sign(transaction) {
            const active = wallet.accounts.find((item) => item.address === account.address);
            if (!active) throw new Error('Switch your wallet back to the account that requested this quote.');
            const [result] = await signer.signTransaction({ account: active, chain, transaction });
            if (!result?.signedTransaction) throw new Error('The wallet did not return a signed transaction.');
            return result.signedTransaction;
          },
        };
      },
    });
  }
  const fallback = [
    ['Phantom', window.phantom?.solana ?? (window.solana?.isPhantom ? window.solana : null)],
    ['Solflare', window.solflare], ['Backpack', window.backpack?.solana],
  ];
  for (const [name, provider] of fallback) {
    if (compatible.has(name) || typeof provider?.connect !== 'function' || typeof provider?.signTransaction !== 'function') continue;
    compatible.set(name, {
      name,
      async connect() {
        const connected = await provider.connect();
        const address = (connected?.publicKey ?? provider.publicKey)?.toBase58();
        if (!address) throw new Error('No Solana address was returned from the wallet.');
        return {
          address,
          async sign(transaction) {
            if (provider.publicKey?.toBase58() !== address) throw new Error('Switch your wallet back to the account that requested this quote.');
            const signed = await provider.signTransaction(VersionedTransaction.deserialize(transaction));
            return signed.serialize();
          },
        };
      },
    });
  }
  return [...compatible.values()];
}
