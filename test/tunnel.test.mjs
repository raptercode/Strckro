import test from 'node:test';
import assert from 'node:assert/strict';
import { start, login, request } from './support/server.mjs';
import { renderTunnelSite, validateTunnelRoutes, TUNNEL_SOCKET } from '../scripts/tunnel-host.mjs';
import { summarizeManagedNginx } from '../scripts/nginx-edge.mjs';

const ACCOUNT = 'a'.repeat(32);
const TOKEN = 'cf-test-token-000000000000000000000000';

// A Cloudflare account with one zone, held in memory.
function fakeCloudflare({ failIngressFor } = {}) {
  const cloud = { records: [], ingress: null, tunnels: new Set(), calls: [] };
  let serial = 0;
  cloud.fetcher = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/client/v4', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    cloud.calls.push(`${init.method} ${path}`);
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    const reply = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ message: 'refused' }] }), { status });
    const zone = { id: 'zone1', name: 'example.com', account: { id: ACCOUNT, name: 'Test' } };
    if (path === '/zones') return reply(!searchParams.get('name') || searchParams.get('name') === zone.name ? [zone] : []);
    if (path === '/zones/zone1/dns_records') {
      if (init.method === 'GET') return reply(cloud.records.filter((record) => record.name === searchParams.get('name')));
      const record = { id: `r${serial += 1}`, ...body };
      cloud.records.push(record);
      return reply(record);
    }
    const recordId = path.match(/^\/zones\/zone1\/dns_records\/(\w+)$/)?.[1];
    if (recordId) {
      const index = cloud.records.findIndex((record) => record.id === recordId);
      if (init.method === 'DELETE') cloud.records.splice(index, 1);
      else cloud.records[index] = { id: recordId, ...body };
      return reply({ id: recordId });
    }
    const tunnels = `/accounts/${ACCOUNT}/cfd_tunnel`;
    if (path === tunnels) { cloud.tunnels.add('tunnel1'); return reply({ id: 'tunnel1' }); }
    if (path === `${tunnels}/tunnel1/token`) return reply('t'.repeat(80));
    if (path === `${tunnels}/tunnel1/configurations`) {
      if (failIngressFor && body.config.ingress.some((rule) => rule.hostname === failIngressFor)) return reply(null, 500);
      cloud.ingress = body.config.ingress;
      return reply({});
    }
    if (path === `${tunnels}/tunnel1/connections`) return reply(null);
    if (path === `${tunnels}/tunnel1`) {
      if (init.method === 'DELETE') cloud.tunnels.delete('tunnel1');
      return reply({ status: 'healthy' });
    }
    return reply(null, 404);
  };
  return cloud;
}

async function connected(t, options) {
  const cloud = fakeCloudflare(options);
  const hostCalls = [];
  const tunnelHelper = async (socket, body) => {
    hostCalls.push(body);
    return { ok: true, configured: true, installed: true, active: true };
  };
  const server = await start({ cloudflareFetcher: cloud.fetcher, tunnelHelper });
  t.after(() => server.app.close());
  const headers = await login(server.base);
  const call = (method, path, body) => request(server.base, path, headers, method, body);
  const connect = await call('POST', '/api/tunnel', { apiToken: TOKEN });
  assert.equal(connect.status, 201, JSON.stringify(connect.body));
  return { ...server, cloud, hostCalls, call };
}

test('connecting creates a tunnel and keeps the API token out of state and responses', async (t) => {
  const { app, cloud, hostCalls, call } = await connected(t);
  assert.deepEqual(cloud.ingress, [{ service: 'http_status:404' }]);
  assert.equal(hostCalls[0].operation, 'tunnel-apply');
  assert.equal(hostCalls[0].token, 't'.repeat(80));
  const stored = JSON.stringify(app.store.snapshot().cloudflareTunnel);
  assert.ok(!stored.includes(TOKEN), 'the API token must be encrypted at rest');
  assert.ok(!stored.includes('t'.repeat(80)), 'the connector token is never stored');
  const view = await call('GET', '/api/tunnel');
  assert.equal(view.body.configured, true);
  assert.equal(view.body.connector.status, 'healthy');
  assert.ok(!JSON.stringify(view.body).includes(TOKEN));
  assert.equal((await call('POST', '/api/tunnel', { apiToken: TOKEN })).status, 400);
});

test('publishing and removing a hostname updates host, ingress and DNS', async (t) => {
  const { cloud, hostCalls, call } = await connected(t);
  const added = await call('POST', '/api/tunnel/routes', { hostname: 'portal.example.com', target: '@portal' });
  assert.equal(added.body.ok, true, JSON.stringify(added.body));
  assert.deepEqual(hostCalls.at(-1).routes.map(({ hostname, target }) => ({ hostname, target })), [{ hostname: 'portal.example.com', target: '@portal' }]);
  assert.deepEqual(cloud.ingress[0], { hostname: 'portal.example.com', service: `unix:${TUNNEL_SOCKET}` });
  assert.equal(cloud.records[0].content, 'tunnel1.cfargotunnel.com');
  assert.equal(cloud.records[0].proxied, true);

  assert.equal((await call('DELETE', '/api/tunnel/routes/portal.example.com')).status, 200);
  assert.equal(cloud.records.length, 0);
  assert.deepEqual(cloud.ingress, [{ service: 'http_status:404' }]);
  assert.deepEqual((await call('GET', '/api/tunnel')).body.routes, []);
});

test('an existing DNS record is replaced only after the owner agrees', async (t) => {
  const { cloud, call } = await connected(t);
  cloud.records.push({ id: 'old', type: 'A', name: 'app.example.com', content: '192.0.2.1' });
  const first = await call('POST', '/api/tunnel/routes', { hostname: 'app.example.com', target: '@portal' });
  assert.equal(first.body.ok, false);
  assert.deepEqual(first.body.conflict, [{ type: 'A', content: '192.0.2.1' }]);
  assert.equal(cloud.records[0].content, '192.0.2.1');
  const replaced = await call('POST', '/api/tunnel/routes', { hostname: 'app.example.com', target: '@portal', replace: true });
  assert.equal(replaced.body.ok, true);
  assert.deepEqual(cloud.records.map((record) => record.type), ['CNAME']);
});

test('a failed publish leaves DNS and the previous routes as they were', async (t) => {
  const { cloud, hostCalls, call } = await connected(t, { failIngressFor: 'bad.example.com' });
  cloud.records.push({ id: 'old', type: 'A', name: 'bad.example.com', content: '192.0.2.1' });
  const result = await call('POST', '/api/tunnel/routes', { hostname: 'bad.example.com', target: '@portal', replace: true });
  assert.equal(result.status, 400);
  assert.equal(cloud.records[0].content, '192.0.2.1');
  assert.deepEqual(hostCalls.at(-1).routes, []);
  assert.deepEqual((await call('GET', '/api/tunnel')).body.routes, []);
});

test('unknown zones and projects are refused, and disconnecting cleans up', async (t) => {
  const { cloud, hostCalls, call } = await connected(t);
  assert.equal((await call('POST', '/api/tunnel/routes', { hostname: 'app.other.net', target: '@portal' })).status, 400);
  assert.equal((await call('POST', '/api/tunnel/routes', { hostname: 'app.example.com', target: 'missing' })).status, 400);
  await call('POST', '/api/tunnel/routes', { hostname: 'app.example.com', target: '@portal' });
  const gone = await call('DELETE', '/api/tunnel');
  assert.equal(gone.status, 200);
  assert.equal(cloud.records.length, 0);
  assert.equal(cloud.tunnels.size, 0);
  assert.equal(hostCalls.at(-1).operation, 'tunnel-remove');
  assert.equal((await call('GET', '/api/tunnel')).body.configured, false);
});

test('the tunnel API needs a signed-in owner, and demo mode creates nothing real', async (t) => {
  const { app, base } = await start();
  t.after(() => app.close());
  assert.equal((await request(base, '/api/tunnel')).status, 401);
  const headers = await login(base);
  assert.equal((await request(base, '/api/tunnel', headers)).body.available, false);
  const refused = await request(base, '/api/tunnel', headers, 'POST', { apiToken: TOKEN });
  assert.equal(refused.status, 400);
  const { 'x-csrf-token': csrf, ...withoutCsrf } = headers;
  assert.equal((await request(base, '/api/tunnel', withoutCsrf, 'POST', { apiToken: TOKEN })).status, 403);
});

test('the tunnel site trusts the visitor address only on its own socket', () => {
  const conf = renderTunnelSite([
    { hostname: 'portal.example.com', port: 3100, portal: true },
    { hostname: 'app.example.com', port: 4001, directives: '    client_max_body_size 10m;\n' }
  ], { proxySnippet: '/etc/nginx/snippets/strckro-proxy.conf', limits: true });
  assert.ok(!/listen (?:\[::\]:)?\d/.test(conf), 'the tunnel site must not listen on TCP');
  assert.equal(conf.match(/set_real_ip_from unix:;/g).length, 2);
  assert.match(conf, /default_server;\n    server_name _;\n    return 404;/);
  const serverFor = (host) => conf.split(/\n(?=server \{)/).find((block) => block.includes(`server_name ${host};`));
  assert.match(serverFor('portal.example.com'), /include \/etc\/nginx\/snippets\/strckro-proxy\.conf;/);
  assert.doesNotMatch(serverFor('app.example.com'), /strckro-proxy/, 'only the Portal receives the proxy secret');
  assert.match(serverFor('app.example.com'), /proxy_pass http:\/\/127\.0\.0\.1:4001;/);
  assert.throws(() => validateTunnelRoutes([{ hostname: 'a.example.com;', target: '@portal' }]));
  assert.throws(() => validateTunnelRoutes([{ hostname: 'a.example.com', target: '../x' }]));
});

test('the tunnel site is not reported as a competing claim on a project hostname', () => {
  const dump = '# configuration file /etc/nginx/sites-enabled/strckro-tunnel.conf:\nserver {\n    server_name app.example.com;\n}\n';
  assert.equal(summarizeManagedNginx(dump, { sitePath: '/s', enabledPath: '/e', hosts: ['app.example.com'], port: 4001 }).claimedByOther, false);
});
