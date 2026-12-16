import { InputError } from './core.mjs';

export const QUERY_MAX_ROWS = 200;
const QUERY_TIMEOUT_MS = 10_000;
const MAX_STATEMENT_CHARS = 20_000;
const MAX_CELL_CHARS = 2_000;

// Drivers are deliberately optional: the Portal core stays dependency-free,
// and each console unlocks only after the owner installs that one driver.
export const DATABASE_DRIVERS = Object.freeze({
  postgresql: Object.freeze({ install: 'pg', import: 'pg' }),
  mysql: Object.freeze({ install: 'mysql2', import: 'mysql2/promise' }),
  mongodb: Object.freeze({ install: 'mongodb', import: 'mongodb' }),
  redis: Object.freeze({ install: 'redis', import: 'redis' })
});

const SQL_READ_STARTERS = new Set(['select', 'show', 'explain', 'describe', 'desc', 'with', 'table', 'values']);
// Inside a statement that starts like a read, any of these still changes
// data or takes a write lock: data-modifying CTEs, SELECT ... INTO,
// SELECT ... FOR UPDATE, EXPLAIN ANALYZE <write>.
const SQL_WRITE_KEYWORDS = /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|into)\b/i;
const MONGO_READ_COMMANDS = new Set(['find', 'aggregate', 'count', 'distinct', 'listCollections', 'listIndexes', 'dbStats', 'collStats', 'ping', 'hello', 'buildInfo', 'serverStatus', 'explain', 'connectionStatus', 'getParameter']);
const MONGO_WRITE_STAGES = new Set(['$out', '$merge']);
const REDIS_READ_COMMANDS = new Set(['GET', 'MGET', 'GETRANGE', 'STRLEN', 'EXISTS', 'TYPE', 'TTL', 'PTTL', 'KEYS', 'SCAN', 'HSCAN', 'SSCAN', 'ZSCAN', 'HGET', 'HGETALL', 'HMGET', 'HKEYS', 'HVALS', 'HLEN', 'LLEN', 'LRANGE', 'LINDEX', 'LPOS', 'SMEMBERS', 'SCARD', 'SISMEMBER', 'SRANDMEMBER', 'ZRANGE', 'ZRANGEBYSCORE', 'ZCARD', 'ZSCORE', 'XRANGE', 'XREVRANGE', 'XLEN', 'BITCOUNT', 'INFO', 'PING', 'ECHO', 'TIME', 'DBSIZE', 'MEMORY', 'OBJECT', 'RANDOMKEY', 'DUMP', 'COMMAND']);
const REDIS_MEMORY_READ = new Set(['USAGE', 'STATS', 'DOCTOR', 'HELP']);

export async function loadDriver(provider, importer = (name) => import(name)) {
  const driver = DATABASE_DRIVERS[provider];
  if (!driver) throw new InputError('Unsupported database provider.');
  try {
    return await importer(driver.import);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

export async function driverAvailability(importer) {
  const entries = await Promise.all(Object.entries(DATABASE_DRIVERS).map(async ([provider, driver]) => {
    const module = await loadDriver(provider, importer).catch(() => null);
    return [provider, { package: driver.install, installed: Boolean(module) }];
  }));
  return Object.fromEntries(entries);
}

/**
 * Blank out comments, string literals and quoted identifiers so the keyword
 * check never reads user data as SQL. This is a convenience for an accurate
 * answer, not the boundary: a read may hold no interior ";" at all (see
 * classifyStatement) and runs in a read-only transaction.
 */
function sqlSkeleton(provider, statement) {
  const text = String(statement ?? '');
  const mysql = provider === 'mysql';
  let out = '';
  let index = 0;
  const lineEnd = () => { const end = text.indexOf('\n', index); return end === -1 ? text.length : end; };
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if ((char === '-' && next === '-') || (mysql && char === '#')) {
      index = lineEnd();
      out += ' ';
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
      out += ' ';
    } else if (char === "'" || char === '"' || (mysql && char === '`')) {
      index += 1;
      while (index < text.length) {
        if (mysql && text[index] === '\\' && char !== '`') index += 2;
        else if (text[index] === char && text[index + 1] === char) index += 2;
        else if (text[index] === char) { index += 1; break; }
        else index += 1;
      }
      out += ' x ';
    } else if (!mysql && char === '$' && !/[A-Za-z0-9_$\u0080-\uffff]/.test(text[index - 1] ?? '')) {
      const tag = text.slice(index).match(/^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/)?.[0];
      if (tag) {
        const end = text.indexOf(tag, index + tag.length);
        index = end === -1 ? text.length : end + tag.length;
        out += ' x ';
      } else { out += char; index += 1; }
    } else { out += char; index += 1; }
  }
  return out;
}

/**
 * Says whether a statement only reads. The answer drives the permission
 * check and the confirmation in the console. It is deliberately strict: a
 * statement it cannot prove to be a read is a write, and that includes any
 * SQL with a ";" before its end. The SQL read path also runs inside a
 * read-only transaction, so the database itself refuses a write the keyword
 * check missed.
 *
 * Returns { kind: 'read' | 'write' | 'empty' | 'invalid', keyword, statements }.
 */
export function classifyStatement(provider, statement) {
  const text = typeof statement === 'string' ? statement.trim() : '';
  if (!text) return { kind: 'empty', keyword: null, statements: 0 };
  if (provider === 'redis') {
    const parts = parseRedisCommand(text);
    const command = (parts[0] ?? '').toUpperCase();
    const read = REDIS_READ_COMMANDS.has(command) && (command !== 'MEMORY' || REDIS_MEMORY_READ.has((parts[1] ?? '').toUpperCase()));
    return { kind: read ? 'read' : 'write', keyword: command || null, statements: 1 };
  }
  if (provider === 'mongodb') {
    let command;
    try { command = JSON.parse(text); } catch { return { kind: 'invalid', keyword: null, statements: 0 }; }
    if (!command || typeof command !== 'object' || Array.isArray(command)) return { kind: 'invalid', keyword: null, statements: 0 };
    const first = Object.keys(command)[0] ?? null;
    if (!first || !MONGO_READ_COMMANDS.has(first)) return { kind: 'write', keyword: first, statements: 1 };
    const stages = first === 'aggregate' ? command.pipeline : first === 'explain' ? command.explain?.pipeline : null;
    const writeStage = Array.isArray(stages) && stages.flatMap((stage) => (stage && typeof stage === 'object' ? Object.keys(stage) : [])).find((key) => MONGO_WRITE_STAGES.has(key));
    if (writeStage) return { kind: 'write', keyword: writeStage, statements: 1 };
    if (first === 'explain' && command.explain && typeof command.explain === 'object') {
      const inner = Object.keys(command.explain)[0];
      if (inner && !MONGO_READ_COMMANDS.has(inner)) return { kind: 'write', keyword: inner, statements: 1 };
    }
    return { kind: 'read', keyword: first, statements: 1 };
  }
  // One statement per read, judged on the raw text: with no interior ";"
  // nothing can follow the statement and end the read-only transaction,
  // however the quoting above is read by the server.
  const body = text.replace(/[;\s]+$/, '');
  const count = body.split(';').length;
  const skeleton = sqlSkeleton(provider, body).trim();
  if (!skeleton) return { kind: 'empty', keyword: null, statements: 0 };
  const starter = skeleton.match(/^\(*\s*([A-Za-z]+)/)?.[1]?.toLowerCase() ?? '';
  if (!SQL_READ_STARTERS.has(starter)) return { kind: 'write', keyword: (starter || skeleton.slice(0, 12)).toUpperCase(), statements: count };
  const keyword = skeleton.match(SQL_WRITE_KEYWORDS)?.[1];
  if (keyword) return { kind: 'write', keyword: keyword.toUpperCase(), statements: count };
  if (count > 1) return { kind: 'write', keyword: ';', statements: count };
  return { kind: 'read', keyword: starter.toUpperCase(), statements: 1 };
}

export function statementIsReadOnly(provider, statement) {
  return classifyStatement(provider, statement).kind === 'read';
}

export function parseRedisCommand(line) {
  const parts = String(line ?? '').match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+/g) ?? [];
  return parts.map((part) => /^["']/.test(part) ? part.slice(1, -1).replace(/\\(.)/g, '$1') : part);
}

export async function runDatabaseQuery({ connection, secret = '', statement, allowWrite = false, importer } = {}) {
  const text = typeof statement === 'string' ? statement.trim() : '';
  if (!text || text.length > MAX_STATEMENT_CHARS) throw new InputError(`Provide a query of at most ${MAX_STATEMENT_CHARS.toLocaleString()} characters.`);
  const adapter = ADAPTERS[connection?.provider];
  if (!adapter) throw new InputError('Unsupported database provider.');
  // Malformed Mongo input must surface as a syntax problem, not as the
  // read-only guard refusing an unclassifiable statement.
  if (connection.provider === 'mongodb') parseMongoCommand(text);
  if (classifyStatement(connection.provider, text).kind === 'empty') throw new InputError('Provide a query to run.');
  if (!allowWrite && !statementIsReadOnly(connection.provider, text)) {
    throw new InputError('This looks like a write command. Enable "allow write commands" to run it.');
  }
  const module = await loadDriver(connection.provider, importer);
  if (!module) {
    const driver = DATABASE_DRIVERS[connection.provider];
    throw new InputError(`The ${driver.install} driver is not installed. Run "npm install ${driver.install}" in the Portal directory, then restart the service.`);
  }
  const started = Date.now();
  // A statement classified as a read always runs read-only, even when the
  // caller may write: the write path is only for statements shown as writes.
  const readOnly = statementIsReadOnly(connection.provider, text);
  const result = await adapter(module, connection, secret, text, readOnly);
  return { provider: connection.provider, durationMs: Date.now() - started, mode: readOnly ? 'read' : 'write', ...result };
}

const ADAPTERS = { postgresql: queryPostgres, mysql: queryMysql, mongodb: queryMongo, redis: queryRedis };

async function queryPostgres(module, connection, secret, statement, readOnly) {
  const { Client } = module.default ?? module;
  const client = new Client({
    host: connection.host,
    port: connection.port,
    database: connection.database || undefined,
    user: connection.username || undefined,
    password: secret || undefined,
    ssl: connection.tls ? true : undefined,
    connectionTimeoutMillis: QUERY_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS
  });
  await client.connect();
  try {
    // The database, not the classifier, has the last word on a read.
    if (readOnly) await client.query('BEGIN TRANSACTION READ ONLY');
    const outcome = await client.query({ text: statement, rowMode: 'array' });
    const result = Array.isArray(outcome) ? outcome[outcome.length - 1] : outcome;
    const allRows = result.rows ?? [];
    return {
      columns: (result.fields ?? []).map((field) => field.name),
      rows: allRows.slice(0, QUERY_MAX_ROWS).map((row) => row.map(formatCell)),
      rowCount: result.rowCount ?? allRows.length,
      command: result.command ?? null,
      truncated: allRows.length > QUERY_MAX_ROWS,
      notice: Array.isArray(outcome) ? `Executed ${outcome.length} statements; showing the last result.` : null
    };
  } finally { await client.end().catch(() => {}); }
}

async function queryMysql(module, connection, secret, statement, readOnly) {
  const mysql = module.default ?? module;
  const client = await mysql.createConnection({
    host: connection.host,
    port: connection.port,
    database: connection.database || undefined,
    user: connection.username || undefined,
    password: secret || undefined,
    ssl: connection.tls ? {} : undefined,
    connectTimeout: QUERY_TIMEOUT_MS,
    rowsAsArray: true
  });
  try {
    if (readOnly) await client.query('START TRANSACTION READ ONLY');
    const [payload, fields] = await client.query({ sql: statement, timeout: QUERY_TIMEOUT_MS });
    if (Array.isArray(payload)) {
      return {
        columns: (fields ?? []).map((field) => field.name),
        rows: payload.slice(0, QUERY_MAX_ROWS).map((row) => (Array.isArray(row) ? row : Object.values(row)).map(formatCell)),
        rowCount: payload.length,
        command: null,
        truncated: payload.length > QUERY_MAX_ROWS,
        notice: null
      };
    }
    return { columns: [], rows: [], rowCount: payload?.affectedRows ?? 0, command: 'OK', truncated: false, notice: `affectedRows=${payload?.affectedRows ?? 0}` };
  } finally { await client.end().catch(() => client.destroy?.()); }
}

async function queryRedis(module, connection, secret, statement) {
  const redis = module.default ?? module;
  const createClient = redis.createClient ?? module.createClient;
  const database = Number.parseInt(connection.database ?? '', 10);
  const client = createClient({
    socket: { host: connection.host, port: connection.port, connectTimeout: QUERY_TIMEOUT_MS, ...(connection.tls ? { tls: true } : {}) },
    username: connection.username || undefined,
    password: secret || undefined,
    database: Number.isInteger(database) ? database : undefined
  });
  client.on('error', () => {});
  await client.connect();
  try {
    return normalizeRedisReply(await client.sendCommand(parseRedisCommand(statement)));
  } finally {
    // node-redis v4 closes with quit(); v5 renamed it to close().
    if (typeof client.close === 'function') await Promise.resolve(client.close()).catch(() => {});
    else if (typeof client.quit === 'function') await client.quit().catch(() => client.disconnect?.());
  }
}

function normalizeRedisReply(reply) {
  if (reply === null || reply === undefined) return { columns: ['reply'], rows: [], rowCount: 0, command: null, truncated: false, notice: '(nil)' };
  if (Array.isArray(reply)) {
    return { columns: ['#', 'value'], rows: reply.slice(0, QUERY_MAX_ROWS).map((item, index) => [String(index), formatCell(item)]), rowCount: reply.length, command: null, truncated: reply.length > QUERY_MAX_ROWS, notice: null };
  }
  if (typeof reply === 'object' && !Buffer.isBuffer(reply)) {
    const entries = Object.entries(reply);
    return { columns: ['field', 'value'], rows: entries.slice(0, QUERY_MAX_ROWS).map(([field, value]) => [field, formatCell(value)]), rowCount: entries.length, command: null, truncated: entries.length > QUERY_MAX_ROWS, notice: null };
  }
  return { columns: ['reply'], rows: [[formatCell(reply)]], rowCount: 1, command: null, truncated: false, notice: null };
}

function parseMongoCommand(statement) {
  let command;
  try { command = JSON.parse(statement); } catch { throw new InputError('MongoDB console expects a JSON command document, e.g. {"find":"users","limit":10}.'); }
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new InputError('MongoDB command must be a JSON object.');
  return command;
}

async function queryMongo(module, connection, secret, statement) {
  const command = parseMongoCommand(statement);
  const { MongoClient } = module.default ?? module;
  const client = new MongoClient(`mongodb://${connection.host}:${connection.port}`, {
    auth: connection.username ? { username: connection.username, password: secret || '' } : undefined,
    tls: connection.tls || undefined,
    directConnection: true,
    serverSelectionTimeoutMS: QUERY_TIMEOUT_MS,
    connectTimeoutMS: QUERY_TIMEOUT_MS,
    socketTimeoutMS: QUERY_TIMEOUT_MS
  });
  await client.connect();
  try {
    const reply = await client.db(connection.database || 'admin').command(command);
    const batch = reply?.cursor?.firstBatch;
    if (Array.isArray(batch)) {
      return { columns: ['document'], rows: batch.slice(0, QUERY_MAX_ROWS).map((doc) => [formatCell(doc)]), rowCount: batch.length, command: null, truncated: batch.length > QUERY_MAX_ROWS, notice: null };
    }
    return { columns: ['reply'], rows: [[formatCell(reply)]], rowCount: 1, command: null, truncated: false, notice: null };
  } finally { await client.close().catch(() => {}); }
}

function formatCell(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `\\x${value.toString('hex').slice(0, MAX_CELL_CHARS)}`;
  const text = typeof value === 'object' ? safeJson(value) : String(value);
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}
