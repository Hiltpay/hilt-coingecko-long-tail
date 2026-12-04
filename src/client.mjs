import { Buffer } from 'buffer';
import { formatRaw } from './catalog.mjs';
import { installedWallets } from './wallets.mjs';

const $ = (id) => document.getElementById(id);
const action = $('action');
const modeSwitch = $('switch-mode');
const tokenRows = $('tokens');
const display = new Intl.NumberFormat('en-US');
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const estimatedDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const prices = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 });
const tokenIcons = { BONK: 'B', WIF: 'W', USDC: '$' };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let info;
let practice = true;
let practiceToken = 'BONK';
let selectedAsset;
let walletAssets = [];
let quote;
let liveReference;
let wallet;
let signer;
let busy = false;

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}

async function api(path, data) {
  const response = await fetch(`api/${path}`, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error || 'Checkout is temporarily unavailable.');
  return json;
}

function setStatus(message = '') {
  $('status').textContent = message;
  $('status').hidden = !message;
}

function setButton(label, disabled = false) {
  const arrow = node('span', '→');
  arrow.setAttribute('aria-hidden', 'true');
  action.replaceChildren(label, arrow);
  action.disabled = disabled;
}

function displayAmount(amount) {
  const [whole, fraction] = amount.split('.');
  return `${display.format(BigInt(whole))}${fraction ? `.${fraction}` : ''}`;
}

function describeRows(target, rows) {
  target.replaceChildren(...rows.map(([label, value]) => {
    const row = node('div');
    row.append(node('dt', label), node('dd', value));
    return row;
  }));
}

function credit() {
  const label = $('data-credit');
  const useSamples = practice && info.liveSource !== 'coinGecko';
  label.textContent = useSamples ? 'Sample market data' : 'Data by ';
  if (!useSamples) {
    const link = node('a', 'CoinGecko API');
    link.href = 'https://www.coingecko.com/en/api';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    label.append(link);
    if (info.liveSource === 'unavailable' || info.liveSource === 'unconfigured') label.append(' · currently unavailable');
  }
}

function renderTokens() {
  const useSamples = practice && info.liveSource !== 'coinGecko';
  const filter = $('asset-search').value.trim().toLowerCase();
  const items = practice ? info.tokens : walletAssets.filter(({ name, mint, symbol }) =>
    !filter || [name, mint, symbol].some((value) => value.toLowerCase().includes(filter)));
  const orderUsd = Number(info.product.priceRaw) / 1e6;
  if (!practice && walletAssets.some(({ estimatedWalletUsd }) => estimatedWalletUsd != null)) {
    const rank = ({ estimatedWalletUsd, unavailable }) => {
      if (unavailable) return 3;
      if (estimatedWalletUsd == null) return 1;
      return estimatedWalletUsd >= orderUsd ? 0 : 2;
    };
    items.sort((left, right) => rank(left) - rank(right));
  }
  $('asset-search-panel').hidden = practice || !wallet || walletAssets.length < 2;
  $('asset-search').disabled = busy || Boolean(liveReference);
  tokenRows.classList.toggle('wallet-assets', !practice);
  tokenRows.replaceChildren(...items.slice(0, 200).map((item) => {
    const market = useSamples ? item.sample : item.market;
    const label = node('label', '', 'token');
    const icon = Object.hasOwn(tokenIcons, item.symbol) ? tokenIcons[item.symbol] : null;
    const mark = node('span', icon || item.symbol[0]?.toUpperCase(), icon ? `token-icon ${item.symbol.toLowerCase()}` : 'token-icon');
    mark.setAttribute('aria-hidden', 'true');
    const copy = node('span', '', 'token-copy');
    let description = 'Direct settlement in USDC';
    if (!practice) {
      const mint = item.native ? '' : ` · ${item.mint.slice(0, 4)}…${item.mint.slice(-4)}`;
      description = `${displayAmount(formatRaw(item.balance, item.decimals))} ${item.unavailable ? 'held' : 'available'}${mint}`;
    } else if (item.symbol !== 'USDC') {
      description = !useSamples && item.reason ? item.reason : `${prices.format(market.price)} reference · ${dollars.format(market.depth)} tracked liquidity`;
    }
    copy.append(node('strong', `${item.name} · ${item.symbol}`), node('small', description));
    if (!practice && item.unavailable) copy.append(node('small', item.unavailable));
    if (!practice && item.estimatedWalletUsd != null) {
      const value = item.estimatedWalletUsd < 0.01 ? 'less than $0.01' : estimatedDollars.format(item.estimatedWalletUsd);
      const coverage = item.estimatedWalletUsd < orderUsd ? ' · below order price' : '';
      copy.append(node('small', `Est. ${value} at CoinGecko price${coverage}`));
    }
    const option = node('input');
    option.type = 'radio';
    option.name = 'token';
    option.value = practice ? item.symbol : item.id;
    option.checked = option.value === (practice ? practiceToken : selectedAsset);
    option.disabled = Boolean(practice ? !useSamples && item.reason : item.unavailable) || busy || Boolean(!practice && liveReference);
    option.addEventListener('change', () => {
      if (practice) practiceToken = item.symbol;
      else selectedAsset = item.id;
      quote = undefined;
      setStatus();
      renderReview();
    });
    label.append(mark, copy, option);
    return label;
  }));
  if (items.length > 200) tokenRows.append(node('p', 'Showing the first 200 results. Search by name or mint for a specific token.', 'asset-empty'));
  if (!practice && wallet && !items.length) tokenRows.append(node('p', filter ? 'No tokens match your search.' : 'This wallet has no supported token balances.', 'asset-empty'));
}

function renderReview() {
  $('review').hidden = !quote;
  $('change-token').hidden = !quote || practice;
  $('change-token').disabled = busy;
  modeSwitch.disabled = busy || Boolean(!practice && liveReference);
  if (!quote) {
    const needsWallet = !practice && !wallet;
    setButton(busy ? 'Preparing checkout' : needsWallet ? 'Connect wallet' : 'Review payment', busy || (!practice && !needsWallet && !selectedAsset));
    return;
  }
  const rows = [[quote.inputIsMaximum ? 'You pay up to' : 'You pay', `${displayAmount(quote.amount)} ${quote.symbol}`],
    ['Merchant receives', `${formatRaw(info.product.priceRaw, 6)} USDC`]];
  if (quote.tokenTax) rows.splice(1, 0, [`Included token tax (${quote.tokenTax.bps / 100}%)`, `${displayAmount(quote.tokenTax.amount)} ${quote.symbol}`]);
  if (!quote.practice && quote.merchant) rows.push(['Merchant wallet', quote.merchant]);
  if (quote.solCost) rows.push(['Estimated network and other costs', `${quote.solCost} SOL`]);
  if (quote.accountDeposit) rows.push(['One-time token account deposit', `${quote.accountDeposit} SOL`]);
  if (quote.temporaryDeposit) rows.push(['Deposit returned in this transaction', `${quote.temporaryDeposit} SOL`]);
  if (Number(quote.expectedSurplus) > 0) rows.push(['Minimum USDC left in your wallet', `${quote.expectedSurplus} USDC`]);
  describeRows($('breakdown'), rows);
  const practiceNote = quote.symbol === 'USDC' ? 'Practice transfer in USDC' : `Practice estimate based on ${quote.sample ? 'sample data' : 'CoinGecko data'}`;
  const marketNote = quote.price ? `CoinGecko ${quote.poolReference ? 'pool price' : 'reference'} ${prices.format(quote.price)} · ${dollars.format(quote.depth)} tracked liquidity. ` : '';
  $('quote-note').textContent = quote.practice ? `${practiceNote}. No funds will move.` : `${marketNote}Review the payment in your wallet.`;
  setButton(busy ? 'Checking payment' : quote.practice ? 'Simulate payment' : 'Sign and pay', busy);
}

function render() {
  const amount = Number(info.product.priceRaw) / 1e6;
  $('price').textContent = amount.toFixed(2);
  $('mode-label').textContent = practice ? 'Practice mode' : 'Solana mainnet';
  $('pay-title').textContent = practice || wallet ? 'Choose a token' : 'Connect your wallet';
  $('panel-description').textContent = practice ? 'Try the checkout without a wallet or funds.' : wallet ?
    'Choose what to spend. The merchant receives USDC.' : 'Connect a Solana wallet to see the tokens you can use.';
  $('wallet-panel').hidden = practice || !wallet;
  $('wallet-label').textContent = wallet ? `${wallet.slice(0, 4)}…${wallet.slice(-4)}` : 'Your Solana wallet';
  $('wallet-connect').textContent = wallet ? 'Change wallet' : 'Connect wallet';
  $('wallet-connect').disabled = busy || Boolean(liveReference);
  if (practice) $('wallet-options').hidden = true;
  modeSwitch.hidden = !info.enabled;
  modeSwitch.textContent = practice ? 'Switch to live checkout' : 'Switch to practice mode';
  renderTokens();
  renderReview();
  credit();
}

function presentReceipt(result) {
  $('form-panel').hidden = true;
  $('receipt-panel').hidden = false;
  modeSwitch.hidden = true;
  $('receipt-title').textContent = result.practice ? 'Practice payment complete' : 'Payment confirmed';
  $('receipt-description').textContent = result.practice ? 'This preview shows what the merchant sees after checkout.' : 'The merchant’s USDC payout is finalized on Solana.';
  const rows = [['You paid', `${displayAmount(result.amount)} ${result.symbol}`], ['Merchant received', `${result.received} USDC`]];
  if (result.merchant) rows.push(['Merchant wallet', result.merchant]);
  describeRows($('receipt-details'), rows);
  $('explorer').hidden = !result.signature;
  if (result.signature) $('explorer').href = `https://explorer.solana.com/tx/${encodeURIComponent(result.signature)}`;
  $('receipt-title').tabIndex = -1;
  $('receipt-title').focus();
}

function openWalletPicker() {
  const choices = installedWallets();
  if (!choices.length) {
    setStatus('No compatible wallet found. Open checkout in a browser with a Solana wallet such as Phantom, Solflare or Backpack.');
    return;
  }
  setStatus();
  const panel = $('wallet-options');
  panel.replaceChildren(...choices.map((choice) => {
    const button = node('button', choice.name, 'wallet-option');
    button.type = 'button';
    button.addEventListener('click', () => perform(async () => {
      panel.hidden = true;
      const connected = await choice.connect();
      const result = await api('assets', { wallet: connected.address });
      signer = connected;
      wallet = connected.address;
      walletAssets = result.assets;
      selectedAsset = undefined;
      $('asset-search').value = '';
    }));
    return button;
  }));
  panel.hidden = false;
  panel.firstElementChild.focus();
}

async function reviewPayment() {
  quote = await api('quote', { symbol: practiceToken, asset: selectedAsset, wallet, practice });
  if (!practice) liveReference = quote.reference;
}

async function settlePayment() {
  if (Date.now() > quote.expiresAt && practice) {
    quote = undefined;
    throw new Error('The quote expired. Review payment again.');
  }
  let signed;
  if (!practice) {
    const existing = await api('status', { reference: quote.reference });
    if (existing.state === 'review' && Date.now() < quote.expiresAt) {
      try { signed = await signer.sign(Buffer.from(quote.transaction, 'base64')); }
      catch { throw new Error('Wallet approval was cancelled or failed.'); }
    }
  }
  let result = practice || signed ? await api('pay', {
    reference: quote.reference, signedTransaction: signed ? Buffer.from(signed).toString('base64') : null,
  }) : await api('status', { reference: quote.reference });
  if (result.state === 'pending' || (result.state === 'review' && Date.now() >= quote.expiresAt)) {
    setStatus(result.state === 'pending' ? 'Payment sent. Waiting for Solana finality…' : 'The quote expired. Waiting for its Solana blockhash to clear…');
    for (let checks = 0; checks < 25 && ['pending', 'review'].includes(result.state); checks += 1) {
      await wait(2500);
      result = await api('status', { reference: quote.reference });
    }
  }
  if (result.state === 'paid') return presentReceipt(result);
  if (['failed', 'expired', 'cancelled'].includes(result.state)) {
    quote = undefined;
    liveReference = undefined;
    throw new Error(result.state === 'failed' ? 'The payment could not be verified. Review a fresh payment.' : 'The quote expired. Review a fresh payment.');
  }
  setStatus('Still waiting on Solana. Check this payment again before starting another.');
}

async function perform(task) {
  if (busy) return;
  setStatus();
  busy = true;
  render();
  try { await task(); } catch (error) { setStatus(error.message); }
  finally {
    busy = false;
    if ($('receipt-panel').hidden) render();
  }
}

modeSwitch.addEventListener('click', () => perform(async () => {
  practice = !practice;
  quote = undefined;
  info = await api(practice ? 'checkout?practice=1' : 'checkout');
  if (info.liveSource === 'coinGecko' && info.tokens.find((item) => item.symbol === practiceToken)?.reason) practiceToken = 'USDC';
}));
$('wallet-connect').addEventListener('click', openWalletPicker);
$('asset-search').addEventListener('input', renderTokens);
$('change-token').addEventListener('click', () => perform(async () => {
  await api('cancel', { reference: liveReference });
  quote = undefined;
  liveReference = undefined;
  selectedAsset = undefined;
}));
action.addEventListener('click', () => {
  if (!practice && !wallet) openWalletPicker();
  else perform(quote ? settlePayment : reviewPayment);
});
$('reset').addEventListener('click', () => {
  quote = undefined;
  liveReference = undefined;
  $('receipt-panel').hidden = true;
  $('form-panel').hidden = false;
  setStatus();
  render();
  $('pay-title').tabIndex = -1;
  $('pay-title').focus();
});

try {
  info = await api('checkout');
  practice = !info.enabled;
  if (info.liveSource === 'coinGecko' && info.tokens.find((item) => item.symbol === practiceToken)?.reason) practiceToken = 'USDC';
  render();
}
catch { setStatus('Could not open checkout. Reload to try again.'); }
