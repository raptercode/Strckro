// The Cloudflare side of a remotely managed tunnel: the tunnel itself, its ingress rules and
// the proxied CNAME that sends each hostname to it. Nothing here touches the host.
import { InputError } from './core.mjs';

const API = 'https://api.cloudflare.com/client/v4';
const ACCOUNT_ID = /^[a-f0-9]{32}$/;
const ADDRESS_TYPES = new Set(['A', 'AAAA', 'CNAME']);

export const tunnelTarget = (tunnelId) => `${tunnelId}.cfargotunnel.com`;
export const validAccountId = (value) => ACCOUNT_ID.test(value);
export const validApiToken = (value) => /^[A-Za-z0-9_-]{20,200}$/.test(value);

export function ingressRules(routes, socket) {
  return [...routes.map((route) => ({ hostname: route.hostname, service: `unix:${socket}` })), { service: 'http_status:404' }];
}

export class CloudflareError extends InputError {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function cloudflareClient(apiToken, fetcher = fetch) {
  async function call(method, path, body) {
    let response;
    let payload;
    try {
      response = await fetcher(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${apiToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000)
      });
      payload = await response.json();
    } catch {
      throw new CloudflareError('Could not reach the Cloudflare API. Check the host internet connection and try again.', 0);
    }
    if (!response.ok || payload?.success !== true) {
      const detail = (payload?.errors ?? []).map((error) => String(error?.message ?? '')).filter(Boolean).join('; ').split(apiToken).join('<redacted>').slice(0, 300);
      if (response.status === 401 || response.status === 403) throw new CloudflareError(`Cloudflare rejected the API token. It needs Account > Cloudflare Tunnel > Edit, Zone > DNS > Edit and Zone > Zone > Read.${detail ? ` (${detail})` : ''}`, response.status);
      throw new CloudflareError(`Cloudflare request failed: ${detail || `HTTP ${response.status}`}`, response.status);
    }
    return payload.result;
  }

  const account = (accountId) => `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`;
  const records = (zoneId) => `/zones/${encodeURIComponent(zoneId)}/dns_records`;

  return {
    // The accounts this token can see, read from its zones so no extra permission is needed.
    async accounts() {
      const zones = await call('GET', '/zones?per_page=50');
      return [...new Map((zones ?? []).filter((zone) => zone.account?.id).map((zone) => [zone.account.id, { id: zone.account.id, name: zone.account.name ?? '' }])).values()];
    },
    createTunnel: (accountId, name) => call('POST', account(accountId), { name, config_src: 'cloudflare' }),
    tunnel: (accountId, tunnelId) => call('GET', `${account(accountId)}/${encodeURIComponent(tunnelId)}`),
    tunnelToken: (accountId, tunnelId) => call('GET', `${account(accountId)}/${encodeURIComponent(tunnelId)}/token`),
    async deleteTunnel(accountId, tunnelId) {
      const path = `${account(accountId)}/${encodeURIComponent(tunnelId)}`;
      // A tunnel cannot be deleted while Cloudflare still counts a connector on it.
      await call('DELETE', `${path}/connections`).catch(() => {});
      return call('DELETE', path);
    },
    putIngress: (accountId, tunnelId, ingress) => call('PUT', `${account(accountId)}/${encodeURIComponent(tunnelId)}/configurations`, { config: { ingress } }),

    // The closest zone the token can see: app.shop.example.co.th -> example.co.th.
    async zoneFor(hostname, accountId) {
      const labels = hostname.split('.');
      for (let index = 0; index <= labels.length - 2; index += 1) {
        const name = labels.slice(index).join('.');
        const zones = await call('GET', `/zones?name=${encodeURIComponent(name)}`);
        const zone = (zones ?? []).find((item) => item.name === name);
        if (!zone) continue;
        if (zone.account?.id !== accountId) throw new InputError(`The zone ${name} belongs to another Cloudflare account than this tunnel.`);
        return zone;
      }
      throw new InputError(`No Cloudflare zone for ${hostname} is visible to this API token.`);
    },
    async addressRecords(zoneId, hostname) {
      const found = await call('GET', `${records(zoneId)}?name=${encodeURIComponent(hostname)}&per_page=100`);
      return (found ?? []).filter((record) => ADDRESS_TYPES.has(record.type) && record.name === hostname);
    },
    createRecord: (zoneId, record) => call('POST', records(zoneId), record),
    updateRecord: (zoneId, recordId, record) => call('PUT', `${records(zoneId)}/${encodeURIComponent(recordId)}`, record),
    deleteRecord: (zoneId, recordId) => call('DELETE', `${records(zoneId)}/${encodeURIComponent(recordId)}`)
  };
}
