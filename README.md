# Hilt Direct Checkout · CoinGecko Long Tail demo

A standalone checkout built for the CoinGecko Long Tail Consumer Apps track. The hosted checkout runs in practice mode. The source also includes an opt-in mainnet example where buyers select a Solana token from their wallet and the configured recipient receives the listed USDC amount. Any USDC left over from the swap stays with the buyer.

The [hosted practice checkout](https://hilt.so/hackathons/coingecko-long-tail/) uses live CoinGecko market data. Switch between BONK and WIF to compare quotes against the same USDC price. Practice mode opens without a wallet and moves no funds.

## Run locally

Use Node.js 22.9 or later.

```sh
npm ci
npm run dev
```

Open <http://127.0.0.1:4317>. Choose a token, review the amount, and select **Simulate payment**. Practice receipts are clearly labelled and represent no transfer. `npm test` runs the pricing, liquidity, signature, and receipt checks.

For live market data, copy `.env.example` to `.env.local`, fill in `COINGECKO_API_KEY` and restart. Practice mode then uses the live price and liquidity checks without connecting a wallet or moving funds. Keep API keys server-side.

## How CoinGecko API is used

- The [onchain token price endpoint](https://docs.coingecko.com/reference/onchain-simple-price) fetches USD reference prices by Solana mint. If the price response omits a recent trade timestamp, the [trades endpoint](https://docs.coingecko.com/reference/token-trades-contract-address) checks for a recent trade CoinGecko has not marked anomalous.
- For SOL, the [CoinGecko aggregate price](https://docs.coingecko.com/reference/simple-price) can supply a timestamped USD price when pool trades are delayed. The pool liquidity and executable swap checks still apply.
- [Top pools by token address](https://docs.coingecko.com/reference/top-pools-contract-address) supplies USD reserves for the three highest-ranked pools for each memecoin. Checkout uses those reserves to screen out low-liquidity tokens at the current order size.
- For infrequently traded tokens, the leading CoinGecko pool can provide a price and reserve reference. The executable route must start from that exact pool and pass the price and minimum-output checks.
- [Token data by addresses](https://docs.coingecko.com/reference/tokens-data-contract-addresses) supplies names and symbols for tokens in the connected wallet. Balances and mint addresses come from Solana RPC.
- With `ENABLE_WALLET_MARKET_DATA=true`, the [Wallet Token Balances endpoint](https://docs.coingecko.com/reference/wallet-token-balances) supplies reference prices for the connected Solana wallet. Checkout shows estimated USD values for spendable balances and lists tokens that appear to cover the order first. The picker still opens with Solana balances if CoinGecko has missing prices or the wallet endpoint is unavailable. The executable quote still checks liquidity, fees, and exact USDC output.
- The reference price sets both the initial token amount and the maximum input value accepted from the swap provider. Checkout also checks Jupiter's minimum output against the required USDC payout. Failed checks leave USDC available. When live market data is missing, the mainnet path does not use sample data.

## How Solana is used

Live checkout uses [Wallet Standard](https://github.com/wallet-standard/wallet-standard) to discover compatible Solana wallets, with support for injected Phantom, Solflare and Backpack providers. Solana RPC reads native SOL and positive SPL token balances. The selected mint must have a CoinGecko reference, adequate pool liquidity and a usable route to USDC. Supported Token-2022 mints may use passive metadata or group extensions and the standard [Token-2022 transfer fee](https://solana.com/developers/docs/tokens/extensions/transfer-fees). Checkout reads the active fee and its cap, includes the tax in the quoted token debit, and simulates a single taxed transfer from the buyer and the exact USDC credit to the merchant. Transfer hooks, frozen balances and balances outside the main token account are ineligible for payment.

Checkout requests raw swap instructions from [Jupiter](https://developers.jup.ag/docs/swap/build) and adds the merchant's exact USDC transfer to the same transaction. The server simulates the complete transaction and checks the buyer's token debit, merchant USDC credit, and estimated SOL cost. The buyer reviews and signs once. The receipt is issued after the same transaction finalizes and its token balance changes verify the expected amounts. USDC payments use a direct transfer.

When a native SOL buyer has neither a wrapped-SOL nor a USDC account, checkout can use [Jupiter exact output](https://developers.jup.ag/docs/api-reference/swap/v1/quote) to send USDC directly to an existing merchant USDC account. The transaction creates and closes a temporary wrapped-SOL account, returns its deposit to the buyer, and verifies the fixed USDC credit and the buyer's maximum SOL debit.

To enable a mainnet instance, set `MERCHANT_WALLET` to the receiving wallet's **public address**, set `ENABLE_LIVE_PAYMENTS=true`, and set `SOLANA_RPC_URL` to an RPC endpoint that supports simulation and finalized transaction lookups. `CHECKOUT_PRICE_USDC` defaults to 25 and takes up to two decimal places. Jupiter's keyless swap route works for local testing. An optional `JUPITER_API_KEY` raises the rate limit. Verify with a separate buyer wallet holding a supported token and enough SOL for costs. Use a merchant wallet with an existing USDC token account to avoid account creation costs. Hosted deployments should set `HOST=0.0.0.0` and supply environment variables through the host's server settings.

## Hackathon scope

The demo covers token selection, CoinGecko market and liquidity checks, a wallet-signed swap with a fixed USDC payout, and settlement receipts. It runs independently of Hilt's production checkout. The sample order is for demonstration and payment attempts reset when the demo server restarts.

## Checkout walkthrough

1. In a configured mainnet instance, connect your Solana wallet and select an asset from your balances. Practice mode uses an example token list and needs no wallet.
2. Review the token amount, USDC payout and any estimated SOL costs. Choose a different token if the selected asset cannot be quoted.
3. Sign the payment in your wallet, or choose **Simulate payment** in practice mode.

The screenshots show practice mode. [Review a BONK quote](screenshots/01-quote.png) · [See the practice receipt](screenshots/02-receipt.png) · [Review the mobile USDC option](screenshots/03-mobile.png) · [See a quote using live CoinGecko data](screenshots/04-live-data.png)

## Mainnet test result

A SOL payment through this demo settled exactly 0.01 USDC to the configured recipient.
