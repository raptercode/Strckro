import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputError } from '../src/core.mjs';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../src/auth.mjs';
import { QUERY_MAX_ROWS, classifyStatement, driverAvailability, loadDriver, parseRedisCommand, runDatabaseQuery, statementIsReadOnly } from '../src/db-query.mjs';
import { start, login, request } from './support/server.mjs';
import { createApplication } from '../src/server.mjs';

const missingModule = () => { const error = new Error('not found'); error.code = 'ERR_MODULE_NOT_FOUND'; throw error; };

test('driver loading treats a missing optional dependency as absent, not an error', async () => {
  assert.equal(await loadDriver('postgresql', missingModule), null);
  const fake = { Client: class {} };
  assert.equal(await loadDriver('postgresql', async () => fake), fake);
  await assert.rejects(loadDriver('sqlite', async () => fake), InputError);
  const availability = await driverAvailability(missingModule);
  assert.deepEqual(availability.postgresql, { package: 'pg', installed: false });
  assert.deepEqual(Object.keys(availability).sort(), ['mongodb', 'mysql', 'postgresql', 'redis']);
});

test('read-only classification covers SQL, Redis commands, and Mongo command documents', () => {
  assert.equal(statementIsReadOnly('postgresql', 'SELECT * FROM users'), true);
  assert.equal(statementIsReadOnly('postgresql', '  explain analyze select 1'), true);
  assert.equal(statementIsReadOnly('postgresql', 'DELETE FROM users'), false);
  assert.equal(statementIsReadOnly('mysql', 'SHOW TABLES'), true);
  assert.equal(statementIsReadOnly('mysql', 'DROP TABLE users'), false);
  assert.equal(statementIsReadOnly('redis', 'GET mykey'), true);
  assert.equal(statementIsReadOnly('redis', 'del mykey'), false);
  assert.equal(statementIsReadOnly('mongodb', '{"find":"users","limit":5}'), true);
  assert.equal(statementIsReadOnly('mongodb', '{"insert":"users","documents":[]}'), false);
  assert.equal(statementIsReadOnly('mongodb', 'not-json'), false);
});

test('redis command parsing honors quoted arguments', () => {
  assert.deepEqual(parseRedisCommand('SET greeting "hello world"'), ['SET', 'greeting', 'hello world']);
  assert.deepEqual(parseRedisCommand("GET 'key with spaces'"), ['GET', 'key with spaces']);
  assert.deepEqual(parseRedisCommand('SCAN 0 MATCH user:*'), ['SCAN', '0', 'MATCH', 'user:*']);
});

test('write statements are rejected before any driver loads unless writes are allowed', async () => {
  const connection = { provider: 'postgresql', host: '127.0.0.1', port: 5432 };
  await assert.rejects(
    runDatabaseQuery({ connection, statement: 'DELETE FROM users', importer: () => assert.fail('driver must not load') }),
    /allow write/i
  );
});

test('a missing driver produces install guidance', async () => {
  const connection = { provider: 'redis', host: '127.0.0.1', port: 6379 };
  await assert.rejects(runDatabaseQuery({ connection, statement: 'PING', importer: missingModule }), /npm install redis/);
});

test('PostgreSQL results are normalized, capped, and cells stringified safely', async () => {
  const captured = {};
  class FakeClient {
    constructor(config) { captured.config = config; }
    async connect() {}
    async query(input) {
      captured.input = input;
      return {
        command: 'SELECT',
        rowCount: QUERY_MAX_ROWS + 50,
        fields: [{ name: 'id' }, { name: 'payload' }, { name: 'seen_at' }],
        rows: Array.from({ length: QUERY_MAX_ROWS + 50 }, (_, index) => [index, { nested: true }, new Date('2026-08-16T00:00:00.000Z')])
      };
    }
    async end() {}
  }
  const connection = { provider: 'postgresql', host: 'db.example.test', port: 5432, database: 'app', username: 'reader', tls: true };
  const importer = async () => ({ default: { Client: FakeClient } });
  const result = await runDatabaseQuery({ connection, secret: 'pw', statement: 'SELECT * FROM events', importer });
  assert.equal(captured.config.ssl, true);
  assert.equal(captured.input.rowMode, 'array');
  assert.equal(result.columns.length, 3);
  assert.equal(result.rows.length, QUERY_MAX_ROWS);
  assert.equal(result.truncated, true);
  assert.equal(result.rowCount, QUERY_MAX_ROWS + 50);
  assert.deepEqual(result.rows[0], ['0', '{"nested":true}', '2026-08-16T00:00:00.000Z']);
  await runDatabaseQuery({ connection: { ...connection, tls: false }, statement: 'SELECT 1', importer });
  assert.equal(captured.config.ssl, false);
});

test('Redis replies normalize scalars, arrays, and hashes', async () => {
  const sent = [];
  const makeModule = (reply) => ({
    createClient: () => ({
      on() {},
      async connect() {},
      async sendCommand(parts) { sent.push(parts); return reply; },
      async quit() {}
    })
  });
  const connection = { provider: 'redis', host: '127.0.0.1', port: 6379, database: '2' };
  const scalar = await runDatabaseQuery({ connection, statement: 'GET greeting', importer: async () => makeModule('hello') });
  assert.deepEqual(scalar.rows, [['hello']]);
  assert.deepEqual(sent.at(-1), ['GET', 'greeting']);
  const hash = await runDatabaseQuery({ connection, statement: 'HGETALL user:1', importer: async () => makeModule({ name: 'a', age: 3 }) });
  assert.deepEqual(hash.columns, ['field', 'value']);
  assert.equal(hash.rowCount, 2);
  const nil = await runDatabaseQuery({ connection, statement: 'GET missing', importer: async () => makeModule(null) });
  assert.equal(nil.notice, '(nil)');
  assert.equal(nil.rowCount, 0);
});

test('MongoDB console requires a JSON command and renders cursor batches as documents', async () => {
  class FakeMongoClient {
    constructor(url, options) { FakeMongoClient.last = { url, options }; }
    async connect() {}
    db(name) {
      FakeMongoClient.dbName = name;
      return { command: async (command) => (command.find ? { cursor: { firstBatch: [{ _id: 1 }, { _id: 2 }] } } : { ok: 1 }) };
    }
    async close() {}
  }
  const importer = async () => ({ MongoClient: FakeMongoClient });
  const connection = { provider: 'mongodb', host: 'mongo.example.test', port: 27017, database: 'app', username: 'reader' };
  await assert.rejects(runDatabaseQuery({ connection, statement: 'find users', importer }), /JSON command/);
  const found = await runDatabaseQuery({ connection, secret: 'pw', statement: '{"find":"users"}', importer });
  assert.deepEqual(found.columns, ['document']);
  assert.equal(found.rowCount, 2);
  assert.equal(FakeMongoClient.dbName, 'app');
  assert.equal(FakeMongoClient.last.options.auth.username, 'reader');
  const ping = await runDatabaseQuery({ connection, statement: '{"ping":1}', importer });
  assert.deepEqual(ping.rows, [['{"ok":1}']]);
});

test('database query API enforces session and CSRF, and audits metadata without the query text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hostmgr-dbq-'));
  const fixedResult = { provider: 'postgresql', durationMs: 7, columns: ['x'], rows: [['1']], rowCount: 1, command: 'SELECT', truncated: false, notice: null };
  const seen = [];
  const app = await createApplication({
    dataPath: join(dir, 'state.sqlite'),
    password: 'correct-horse-battery-staple',
    secretKey: Buffer.alloc(32, 7).toString('base64'),
    mode: 'demo',
    sandboxClone: false,
    metricsEnabled: false,
    databaseDrivers: async () => ({ postgresql: { package: 'pg', installed: true } }),
    databaseQuery: async (input) => { seen.push(input); return fixedResult; }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@local.test', password: 'correct-horse-battery-staple' }) });
  const session = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const authed = { cookie, 'content-type': 'application/json', 'x-csrf-token': session.csrfToken };

  const created = await (await fetch(`${base}/api/databases`, { method: 'POST', headers: authed, body: JSON.stringify({ name: 'app-postgres', provider: 'postgresql', host: '127.0.0.1', port: 5432, database: 'app', username: 'reader', password: 'secret-pw', tls: true }) })).json();
  const id = created.connection.id;
  const updated = await fetch(`${base}/api/databases/${id}`, {
    method: 'PATCH', headers: authed, body: JSON.stringify({ host: 'db.internal', tls: false })
  });
  assert.equal(updated.status, 200);
  const { connection } = await updated.json();
  assert.equal(connection.id, id);
  assert.equal(connection.tls, false);
  assert.equal(connection.hasPassword, true);
  assert.doesNotMatch(JSON.stringify(connection), /secret-pw|encryptedSecret/);

  assert.equal((await fetch(`${base}/api/databases/${id}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${base}/api/databases/${id}/query`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);

  const listed = await (await fetch(`${base}/api/databases`, { headers: { cookie } })).json();
  assert.equal(listed.drivers.postgresql.installed, true);

  const ok = await (await fetch(`${base}/api/databases/${id}/query`, { method: 'POST', headers: authed, body: JSON.stringify({ statement: 'SELECT secret_column FROM t', allowWrite: false }) })).json();
  assert.deepEqual(ok.result, fixedResult);
  assert.equal(seen[0].statement, 'SELECT secret_column FROM t');
  assert.equal(seen[0].secret, 'secret-pw');
  assert.equal(seen[0].connection.host, 'db.internal');
  assert.equal(seen[0].connection.tls, false);

  const missing = await fetch(`${base}/api/databases/00000000-0000-0000-0000-000000000000/query`, { method: 'POST', headers: authed, body: JSON.stringify({ statement: 'SELECT 1' }) });
  assert.equal(missing.status, 404);

  const audit = await (await fetch(`${base}/api/audit`, { headers: { cookie } })).json();
  const event = audit.events.find((item) => item.action === 'database.query');
  assert.ok(event);
  assert.match(event.detail, /1 row\(s\) in 7 ms/);
  assert.doesNotMatch(JSON.stringify(event), /secret_column/);
});

test('a statement is a read only when nothing in it can change data', () => {
  const kind = (provider, statement) => classifyStatement(provider, statement).kind;
  // Text inside strings, comments and quoted names is data, not SQL.
  assert.equal(kind('postgresql', "select 'delete' as update_date from t -- drop table t"), 'read');
  assert.equal(kind('mysql', 'select `update` from t # delete'), 'read');
  assert.equal(kind('postgresql', '(select 1) union (select 2);'), 'read');
  // Writes that begin like reads.
  assert.deepEqual(classifyStatement('postgresql', 'with gone as (delete from t returning *) select * from gone'), { kind: 'write', keyword: 'DELETE', statements: 1 });
  assert.equal(kind('postgresql', 'select * into copy from t'), 'write');
  assert.equal(kind('postgresql', 'select * from t for update'), 'write');
  assert.equal(kind('postgresql', 'explain analyze update t set a = 1'), 'write');
  // A second statement is never a read, however the first one is quoted:
  // it could end the read-only transaction and then write.
  assert.equal(kind('postgresql', 'select 1; delete from t'), 'write');
  assert.equal(kind('postgresql', "select 'a\\'; commit; delete from t; --'"), 'write');
  assert.equal(kind('postgresql', "select E'\\''; commit; delete from t; --"), 'write');
  assert.equal(kind('postgresql', 'select 1 as a$b$; commit; delete from t; select 2 as c$b$'), 'write');
  assert.deepEqual(classifyStatement('postgresql', "select ';' ; select 2"), { kind: 'write', keyword: ';', statements: 3 });
  assert.equal(kind('postgresql', '  -- nothing to run'), 'empty');
  assert.equal(kind('mongodb', '{"aggregate":"a","pipeline":[{"$match":{}},{"$out":"b"}],"cursor":{}}'), 'write');
  assert.equal(kind('mongodb', '{"explain":{"delete":"a","deletes":[]}}'), 'write');
  assert.equal(kind('mongodb', '[1]'), 'invalid');
  assert.equal(kind('redis', 'MEMORY USAGE key'), 'read');
  assert.equal(kind('redis', 'memory purge'), 'write');
  assert.equal(kind('redis', 'FLUSHALL'), 'write');
});

test('SQL reads run inside a read-only transaction and writes do not', async () => {
  const calls = [];
  class FakeClient {
    async connect() {}
    async query(input) { calls.push(typeof input === 'string' ? input : input.text); return { command: 'X', rowCount: 0, fields: [], rows: [] }; }
    async end() {}
  }
  const postgres = { provider: 'postgresql', host: 'h', port: 5432, database: 'app' };
  const importer = async () => ({ Client: FakeClient });
  assert.equal((await runDatabaseQuery({ connection: postgres, statement: 'select 1', importer })).mode, 'read');
  assert.deepEqual(calls.splice(0), ['BEGIN TRANSACTION READ ONLY', 'select 1']);
  // Permission to write does not loosen a statement shown as a read.
  await runDatabaseQuery({ connection: postgres, statement: 'select 1', allowWrite: true, importer });
  assert.deepEqual(calls.splice(0), ['BEGIN TRANSACTION READ ONLY', 'select 1']);
  assert.equal((await runDatabaseQuery({ connection: postgres, statement: 'delete from t', allowWrite: true, importer })).mode, 'write');
  assert.deepEqual(calls.splice(0), ['delete from t']);

  const mysqlCalls = [];
  const mysqlImporter = async () => ({ createConnection: async () => ({ async query(input) { mysqlCalls.push(typeof input === 'string' ? input : input.sql); return [[], []]; }, async end() {} }) });
  await runDatabaseQuery({ connection: { provider: 'mysql', host: 'h', port: 3306, database: 'app' }, statement: 'show tables', importer: mysqlImporter });
  assert.deepEqual(mysqlCalls, ['START TRANSACTION READ ONLY', 'show tables']);
});

test('database access follows the organization and the read/write permission of each member', async (t) => {
  const ran = [];
  const { app, base } = await start({
    databaseDrivers: async () => ({ postgresql: { package: 'pg', installed: true } }),
    databaseQuery: async (input) => { ran.push(input); return { provider: 'postgresql', durationMs: 1, columns: [], rows: [], rowCount: 0, command: null, truncated: false, notice: null }; }
  });
  t.after(() => app.close());
  const PASSWORD = 'Database-Test-Password-739!';
  const password = hashPassword(PASSWORD);
  const [orgA, orgB, readerId, writerId, outsiderId] = Array.from({ length: 5 }, () => randomUUID());
  await app.store.update((state) => {
    state.organizations.push({ id: orgA, name: 'Alpha' }, { id: orgB, name: 'Beta' });
    for (const [id, email] of [[readerId, 'reader@example.test'], [writerId, 'writer@example.test'], [outsiderId, 'outsider@example.test']]) state.users.push({ id, email, password, role: 'user', status: 'active', authVersion: 1 });
    state.memberships.push({ userId: readerId, organizationId: orgA, permissions: ['database.read'] }, { userId: writerId, organizationId: orgA, permissions: ['database.write'] }, { userId: outsiderId, organizationId: orgB, permissions: ['database.write'] }, { userId: outsiderId, organizationId: orgA, permissions: ['project.view'] });
  });
  const master = await login(base);
  const reader = await login(base, 'reader@example.test', PASSWORD);
  const writer = await login(base, 'writer@example.test', PASSWORD);
  const outsider = await login(base, 'outsider@example.test', PASSWORD);
  const connection = (name, organizationId) => request(base, '/api/databases', master, 'POST', { name, provider: 'postgresql', host: '127.0.0.1', port: 5432, database: 'app', organizationId });
  const shared = (await connection('alpha-db', orgA)).body.connection;
  const hostOnly = (await connection('host-db')).body.connection;
  assert.equal(shared.organizationName, 'Alpha');
  assert.deepEqual(shared.access, { read: true, write: true, manage: true });
  assert.equal((await connection('ghost-db', randomUUID())).status, 400);

  // Members see only what their organization shares, with their own rights.
  const seen = (await request(base, '/api/databases', reader)).body.connections;
  assert.deepEqual(seen.map((item) => [item.name, item.access]), [['alpha-db', { read: true, write: false, manage: false }]]);
  assert.deepEqual((await request(base, '/api/databases', writer)).body.connections[0].access, { read: true, write: true, manage: false });
  assert.deepEqual((await request(base, '/api/databases', outsider)).body.connections, []);
  assert.equal((await request(base, '/api/databases', master)).body.connections.length, 2);

  const query = (who, id, statement, allowWrite = false) => request(base, `/api/databases/${id}/query`, who, 'POST', { statement, allowWrite });
  const check = (who, id, statement) => request(base, `/api/databases/${id}/classify`, who, 'POST', { statement });

  // The check answers before anything runs.
  assert.deepEqual((await check(reader, shared.id, 'select 1')).body, { ok: true, kind: 'read', keyword: 'SELECT', statements: 1, allowed: true, access: { read: true, write: false, manage: false } });
  const refused = (await check(reader, shared.id, 'delete from t')).body;
  assert.deepEqual([refused.kind, refused.keyword, refused.allowed], ['write', 'DELETE', false]);
  assert.equal((await check(writer, shared.id, 'delete from t')).body.allowed, true);
  assert.equal(ran.length, 0);

  // Read-only member: reads run, writes never reach the database, even when asked for.
  const read = await query(reader, shared.id, 'select 1');
  assert.deepEqual([read.status, read.body.mode, ran.at(-1).allowWrite], [200, 'read', false]);
  const denied = await query(reader, shared.id, 'delete from secret_table', true);
  assert.equal(denied.status, 403);
  assert.match(denied.body.error, /read-only/);
  assert.equal((await query(reader, shared.id, 'select 1; delete from t', true)).status, 403);
  assert.equal(ran.length, 1);

  // Writer: a write still needs the explicit confirmation flag.
  const wrote = await query(writer, shared.id, 'delete from t', true);
  assert.deepEqual([wrote.status, wrote.body.mode, ran.at(-1).allowWrite], [200, 'write', true]);

  // Other organizations and host-only connections do not exist for a member.
  assert.equal((await query(outsider, shared.id, 'select 1')).status, 404);
  assert.equal((await query(writer, hostOnly.id, 'select 1')).status, 404);
  assert.equal((await check(writer, hostOnly.id, 'select 1')).status, 404);
  assert.equal((await request(base, `/api/databases/${shared.id}`, writer, 'PATCH', { organizationId: orgB })).status, 403);
  assert.equal((await request(base, `/api/databases/${shared.id}`, writer, 'PATCH', { tls: false })).status, 403);
  assert.equal((await request(base, `/api/databases/${shared.id}`, writer, 'DELETE')).status, 403);
  const edited = await request(base, `/api/databases/${shared.id}`, master, 'PATCH', { port: 5433 });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.connection.port, 5433);
  assert.equal(edited.body.connection.organizationId, orgA);

  // A Master moves the connection; access follows at once.
  const moved = await request(base, `/api/databases/${shared.id}`, master, 'PATCH', { organizationId: orgB });
  assert.equal(moved.body.connection.organizationName, 'Beta');
  assert.equal((await query(reader, shared.id, 'select 1')).status, 404);
  assert.equal((await query(outsider, shared.id, 'select 1')).status, 200);
  assert.equal((await request(base, `/api/databases/${shared.id}`, master, 'PATCH', { organizationId: null })).body.connection.organizationId, null);
  assert.equal((await query(outsider, shared.id, 'select 1')).status, 404);

  const audit = app.store.snapshot().audit;
  const refusal = audit.find((event) => event.action === 'database.write' && event.outcome === 'denied');
  assert.equal(refusal.actorUserId, readerId);
  assert.equal(refusal.organizationId, orgA);
  assert.doesNotMatch(JSON.stringify(audit), /secret_table/);
  assert.ok(audit.some((event) => event.action === 'database.write' && event.outcome === 'success' && event.actorUserId === writerId));
  assert.equal(audit.filter((event) => event.action === 'database.access').length, 2);
});
