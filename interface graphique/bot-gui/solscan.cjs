const { isSolanaPublicKey } = require('./settings-store.cjs');

async function discoverOwners(input, key, request = fetch) {
  let link;
  try { link = new URL(input); } catch { throw new Error('Lien Solscan invalide.'); }
  const match = /^\/(account|token)\/([1-9A-HJ-NP-Za-km-z]+)\/?$/.exec(link.pathname);
  if (link.origin !== 'https://solscan.io' || !match || !isSolanaPublicKey(match[2]) ||
      (link.searchParams.has('cluster') && link.searchParams.get('cluster') !== 'mainnet-beta')) {
    throw new Error('Utilise un lien de compte ou de token Solscan du réseau principal.');
  }
  if (match[1] === 'account') return [match[2]];
  if (!key) throw new Error('Pour récupérer les détenteurs, lance la console avec SOLSCAN_API_KEY.');
  const url = new URL('https://pro-api.solscan.io/v2.0/token/holders');
  url.search = new URLSearchParams({ address: match[2], page: '1', page_size: '10' });
  const response = await request(url, { headers: { token: key }, redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error('Solscan a refusé la demande (HTTP ' + response.status + ').');
  const body = await response.json();
  if (!body.success || !Array.isArray(body.data?.items)) throw new Error('Réponse Solscan invalide.');
  return [...new Set(body.data.items.slice(0, 10).map(item => item.owner).filter(isSolanaPublicKey))];
}
module.exports = { discoverOwners };
