import { randomBytes } from 'node:crypto';
import { hostname as machineName } from 'node:os';
import { appendAudit, validateDomain, InputError } from '../core.mjs';
import { callHostHelper } from '../helper-client.mjs';
import { cloudflareClient, ingressRules, tunnelTarget, validAccountId, validApiToken } from '../cloudflare-tunnel.mjs';
import { TUNNEL_MAX_ROUTES, TUNNEL_PORTAL_TARGET, TUNNEL_SOCKET } from '../../scripts/tunnel-host.mjs';
import { requestContext } from '../request-context.mjs';
import { readJson, sendJson } from '../http.mjs';

export function createTunnelRoutes({ options, mode, store, vault, requireSession }) {
  const fetcher = options.cloudflareFetcher;
  const helper = options.tunnelHelper ?? callHostHelper;
  // Demo mode must not create real tunnels or DNS records; only an injected fetcher runs there.
  const live = mode === 'host' || Boolean(fetcher);
  const onHost = mode === 'host' || Boolean(options.tunnelHelper);
  let queue = Promise.resolve();
  // Each change rewrites the whole route list, so changes must not overlap.
  const serial = (work) => {
    const result = queue.then(work, work);
    queue = result.catch(() => {});
    return result;
  };

  const current = () => store.snapshot().cloudflareTunnel;
  const configured = () => {
    const tunnel = current();
    if (!tunnel) throw new InputError('Connect Cloudflare first.');
    return tunnel;
  };
  const clientFor = (tunnel) => {
    if (!vault) throw new InputError('Credential vault is not configured.');
    return cloudflareClient(vault.decrypt(tunnel.encryptedApiToken), fetcher);
  };

  async function host(request) {
    if (!onHost) return { configured: true, installed: true, active: false, simulated: true };
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET ?? options.helperSocket;
    if (!socketPath && !options.tunnelHelper) throw new InputError('The host deployment helper is not configured. Re-run the Strckro installer.');
    const result = await helper(socketPath, request);
    if (result.ok === false) throw new InputError(result.error || 'The host helper rejected the tunnel change.');
    return result;
  }

  async function applyRoutes(client, tunnel, routes) {
    await host({ operation: 'tunnel-apply', routes });
    await client.putIngress(tunnel.accountId, tunnel.tunnelId, ingressRules(routes, TUNNEL_SOCKET));
  }

  async function save(action, detail, change) {
    await store.update((state) => {
      change(state);
      appendAudit(state, { action, outcome: 'success', actor: 'owner', target: 'cloudflare-tunnel', detail });
    });
  }

  async function view() {
    const tunnel = current();
    const state = store.snapshot();
    const result = {
      configured: Boolean(tunnel),
      available: live && Boolean(vault),
      simulated: mode !== 'host',
      maxRoutes: TUNNEL_MAX_ROUTES,
      projects: state.projects.filter((project) => project.serviceType !== 'worker' && project.port).map((project) => ({ slug: project.slug, name: project.name, port: project.port })),
      routes: (tunnel?.routes ?? []).map(({ hostname, target }) => ({ hostname, target }))
    };
    if (!tunnel) return result;
    const [connector, edge] = await Promise.all([
      host({ operation: 'tunnel-status' }).catch(() => null),
      live && vault ? clientFor(tunnel).tunnel(tunnel.accountId, tunnel.tunnelId).then((item) => item?.status ?? null, () => null) : null
    ]);
    return {
      ...result,
      name: tunnel.name,
      tunnelId: tunnel.tunnelId,
      accountId: tunnel.accountId,
      connectedAt: tunnel.createdAt,
      connector: { active: connector?.active === true, status: edge }
    };
  }

  async function connect(input) {
    if (!vault) throw new InputError('Credential vault is not configured.');
    if (!live) throw new InputError('Demo mode cannot create a real Cloudflare Tunnel. Use an installed Strckro host.');
    if (current()) throw new InputError('Cloudflare is already connected. Disconnect it first.');
    const apiToken = typeof input.apiToken === 'string' ? input.apiToken.trim() : '';
    if (!validApiToken(apiToken)) throw new InputError('Enter a Cloudflare API token.');
    const client = cloudflareClient(apiToken, fetcher);
    let accountId = typeof input.accountId === 'string' ? input.accountId.trim().toLowerCase() : '';
    if (!accountId) {
      const accounts = await client.accounts();
      if (accounts.length !== 1) throw new InputError(accounts.length ? 'This token reaches more than one account. Enter the Account ID.' : 'This token sees no zone. Enter the Account ID and check the token permissions.');
      accountId = accounts[0].id;
    }
    if (!validAccountId(accountId)) throw new InputError('The Account ID is 32 characters, 0-9 and a-f.');
    const name = `strckro-${machineName().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40)}-${randomBytes(3).toString('hex')}`;
    const created = await client.createTunnel(accountId, name);
    try {
      const token = await client.tunnelToken(accountId, created.id);
      await client.putIngress(accountId, created.id, ingressRules([], TUNNEL_SOCKET));
      await host({ operation: 'tunnel-apply', routes: [], token });
      await save('tunnel.connect', `Created Cloudflare Tunnel ${name}`, (state) => {
        state.cloudflareTunnel = { accountId, tunnelId: created.id, name, encryptedApiToken: vault.encrypt(apiToken), routes: [], createdAt: new Date().toISOString() };
      });
    } catch (error) {
      await host({ operation: 'tunnel-remove' }).catch(() => {});
      await client.deleteTunnel(accountId, created.id).catch(() => {});
      throw error;
    }
  }

  function routeTarget(value) {
    const target = typeof value === 'string' ? value : '';
    if (target === TUNNEL_PORTAL_TARGET) return target;
    const project = store.snapshot().projects.find((item) => item.slug === target);
    if (!project || project.serviceType === 'worker' || !project.port) throw new InputError('Choose the Portal or a web project.');
    return target;
  }

  async function addRoute(input) {
    const tunnel = configured();
    const hostname = validateDomain({ hostname: typeof input.hostname === 'string' ? input.hostname.trim().replace(/\.$/, '') : '' });
    const target = routeTarget(input.target);
    if (tunnel.routes.some((route) => route.hostname === hostname)) throw new InputError('This hostname is already on the tunnel.');
    if (tunnel.routes.length >= TUNNEL_MAX_ROUTES) throw new InputError(`A tunnel takes up to ${TUNNEL_MAX_ROUTES} hostnames.`);
    // A proxied record would cut mail clients and other servers off from the mail host.
    if (hostname === store.snapshot().mail?.hostname) throw new InputError('The mail hostname cannot go through a tunnel.');
    const client = clientFor(tunnel);
    const zone = await client.zoneFor(hostname, tunnel.accountId);
    const content = tunnelTarget(tunnel.tunnelId);
    const existing = await client.addressRecords(zone.id, hostname);
    const foreign = existing.filter((record) => !(record.type === 'CNAME' && record.content === content));
    if (foreign.length && input.replace !== true) {
      return { ok: false, conflict: foreign.map(({ type, content: value }) => ({ type, content: value })) };
    }
    const routes = [...tunnel.routes, { hostname, target, zoneId: zone.id }];
    const record = { type: 'CNAME', name: hostname, content, proxied: true, ttl: 1 };
    try {
      await applyRoutes(client, tunnel, routes);
      // Point DNS here last, once the host already answers for the hostname.
      const [first, ...rest] = existing;
      for (const extra of rest) await client.deleteRecord(zone.id, extra.id);
      if (first) await client.updateRecord(zone.id, first.id, record);
      else await client.createRecord(zone.id, record);
    } catch (error) {
      await applyRoutes(client, tunnel, tunnel.routes).catch(() => {});
      throw error;
    }
    await save('tunnel.route_add', `Published ${hostname} through the tunnel`, (state) => { state.cloudflareTunnel.routes = routes; });
    return { ok: true };
  }

  // Deletes only a record that still points at this tunnel; anything edited since stays.
  async function removeRecord(client, tunnel, route) {
    for (const record of await client.addressRecords(route.zoneId, route.hostname)) {
      if (record.type === 'CNAME' && record.content === tunnelTarget(tunnel.tunnelId)) await client.deleteRecord(route.zoneId, record.id);
    }
  }

  async function removeRoute(hostname) {
    const tunnel = configured();
    const route = tunnel.routes.find((item) => item.hostname === hostname);
    if (!route) throw new InputError('This hostname is not on the tunnel.');
    const client = clientFor(tunnel);
    const routes = tunnel.routes.filter((item) => item !== route && item.hostname !== hostname);
    await removeRecord(client, tunnel, route);
    await applyRoutes(client, tunnel, routes);
    await save('tunnel.route_remove', `Removed ${hostname} from the tunnel`, (state) => { state.cloudflareTunnel.routes = routes; });
  }

  // Rewrites host and Cloudflare from the saved list, for example after a failed update.
  async function repair() {
    const tunnel = configured();
    const client = clientFor(tunnel);
    const token = await client.tunnelToken(tunnel.accountId, tunnel.tunnelId);
    await host({ operation: 'tunnel-apply', routes: tunnel.routes, token });
    await client.putIngress(tunnel.accountId, tunnel.tunnelId, ingressRules(tunnel.routes, TUNNEL_SOCKET));
    await save('tunnel.repair', 'Re-applied the tunnel configuration', () => {});
  }

  // force: forget the tunnel even when Cloudflare cannot be reached, for example with a revoked token.
  async function disconnect(force) {
    const tunnel = configured();
    const leftovers = [];
    let client = null;
    try {
      client = clientFor(tunnel);
      for (const route of tunnel.routes) await removeRecord(client, tunnel, route);
    } catch (error) {
      if (!force) throw error;
      leftovers.push('DNS records');
    }
    await host({ operation: 'tunnel-remove' });
    try { await client.deleteTunnel(tunnel.accountId, tunnel.tunnelId); }
    catch { leftovers.push('the tunnel'); }
    const detail = leftovers.length ? `Disconnected. Delete ${leftovers.join(' and ')} in the Cloudflare dashboard.` : 'Disconnected Cloudflare Tunnel';
    await save('tunnel.disconnect', detail, (state) => { state.cloudflareTunnel = null; });
    return { ok: true, detail };
  }

  // Called while a project is deleted. The project goes either way, so failures are only logged.
  function removeProject(slug) {
    return serial(async () => {
      for (const route of current()?.routes.filter((item) => item.target === slug) ?? []) {
        try { await removeRoute(route.hostname); }
        catch (error) {
          console.error('tunnel route cleanup failed', { slug, hostname: route.hostname, error: error.message });
          await store.update((state) => {
            if (state.cloudflareTunnel) state.cloudflareTunnel.routes = state.cloudflareTunnel.routes.filter((item) => item.hostname !== route.hostname);
          });
        }
      }
    });
  }

  // Project port or Nginx settings changed; the host renders them from the database.
  function refresh() {
    return serial(async () => {
      const tunnel = current();
      if (tunnel?.routes.length) await host({ operation: 'tunnel-apply', routes: tunnel.routes }).catch((error) => console.error('tunnel refresh failed', error.message));
    });
  }

  async function request(request, response, url) {
    if (url.pathname !== '/api/tunnel' && !url.pathname.startsWith('/api/tunnel/')) return false;
    const write = request.method !== 'GET';
    if (!requireSession(request, response, write)) return;
    if (requestContext.getStore().user?.role !== 'master') return sendJson(response, 403, { error: 'Only the owner can manage Cloudflare Tunnel.' });
    if (request.method === 'GET' && url.pathname === '/api/tunnel') return sendJson(response, 200, await view());
    if (request.method === 'POST' && url.pathname === '/api/tunnel') {
      const input = await readJson(request);
      await serial(() => connect(input));
      return sendJson(response, 201, await view());
    }
    if (request.method === 'DELETE' && url.pathname === '/api/tunnel') {
      return sendJson(response, 200, await serial(() => disconnect(url.searchParams.get('force') === '1')));
    }
    if (request.method === 'POST' && url.pathname === '/api/tunnel/repair') {
      await serial(repair);
      return sendJson(response, 200, await view());
    }
    if (request.method === 'POST' && url.pathname === '/api/tunnel/routes') {
      const input = await readJson(request);
      return sendJson(response, 200, await serial(() => addRoute(input)));
    }
    const routeMatch = url.pathname.match(/^\/api\/tunnel\/routes\/([a-z0-9.-]{1,253})$/);
    if (request.method === 'DELETE' && routeMatch) {
      await serial(() => removeRoute(routeMatch[1]));
      return sendJson(response, 200, { ok: true });
    }
    return false;
  }

  return { request, removeProject, refresh };
}
