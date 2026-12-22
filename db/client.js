import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;

let pool = null;
let mainPool = null;

function resolveDirectConnectionString() {
  return process.env.DATABASE_PRIVATE_URL || process.env.DATABASE_URL || null;
}

function hasDirectPgConfig() {
  return Boolean(resolveDirectConnectionString() || process.env.PGHOST);
}

function hasProxyConfig() {
  return Boolean(process.env.PG_PROXY_URL && process.env.PG_PROXY_TOKEN);
}

export function getDbMode() {
  if (hasDirectPgConfig()) return 'pg';
  if (hasProxyConfig()) return 'pg-proxy';
  return 'unconfigured';
}

function resolveSslOption(connectionString, host = '') {
  const sslMode = (process.env.PGSSLMODE || '').toLowerCase();
  if (sslMode === 'disable') return false;

  const target = `${connectionString || ''} ${host}`.toLowerCase();
  if (
    target.includes('.railway.internal') ||
    target.includes('localhost') ||
    target.includes('127.0.0.1')
  ) {
    return false;
  }

  if (sslMode === 'require' || process.env.NODE_ENV === 'production') {
    return { rejectUnauthorized: false };
  }
  return false;
}

function getPool() {
  if (pool) return pool;
  const connectionString = resolveDirectConnectionString();
  const ssl = resolveSslOption(connectionString, process.env.PGHOST || '');
  pool = connectionString
    ? new Pool({ connectionString, ssl, max: 10 })
    : new Pool({ ssl, max: 10 });
  return pool;
}

/** Second database that receives a copy of every record. Optional. */
export function hasMainDb() {
  const url = process.env.MAIN_DATABASE_URL;
  return Boolean(url) && url !== resolveDirectConnectionString();
}

export function getMainPool() {
  if (mainPool) return mainPool;
  const connectionString = process.env.MAIN_DATABASE_URL;
  mainPool = new Pool({
    connectionString,
    ssl: resolveSslOption(connectionString),
    max: 3,
    connectionTimeoutMillis: 10_000,
    query_timeout: 120_000,
  });
  // Without a listener, a dropped idle connection would crash the app.
  mainPool.on('error', (err) => console.error('Main DB idle connection error:', err.message));
  return mainPool;
}

async function queryViaProxy(sql, params = []) {
  const baseUrl = process.env.PG_PROXY_URL.replace(/\/+$/, '');
  const dbName = process.env.PG_PROXY_DB || 'NUrul_DB';
  const res = await fetch(`${baseUrl}/api/sql`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.PG_PROXY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      db_name: dbName,
      sql,
      params,
    }),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`pg-proxy returned non-JSON (${res.status}): ${text.slice(0, 300)}`);
  }

  if (!res.ok) {
    const msg = json?.error || json?.message || json?.detail || text || `HTTP ${res.status}`;
    throw new Error(`pg-proxy error (${res.status}): ${msg}`);
  }

  if (json?.error) {
    throw new Error(`pg-proxy SQL error: ${json.error}`);
  }

  return {
    rows: Array.isArray(json.rows) ? json.rows : [],
    rowCount: typeof json.rowCount === 'number' ? json.rowCount : (Array.isArray(json.rows) ? json.rows.length : 0),
    command: json.command || null,
  };
}

export async function query(sql, params = []) {
  const mode = getDbMode();
  if (mode === 'pg') {
    const result = await getPool().query(sql, params);
    return {
      rows: result.rows || [],
      rowCount: typeof result.rowCount === 'number' ? result.rowCount : 0,
      command: result.command || null,
    };
  }
  if (mode === 'pg-proxy') {
    return queryViaProxy(sql, params);
  }
  throw new Error(
    'Database is not configured. Set DATABASE_URL (or DATABASE_PRIVATE_URL / PGHOST) for direct PostgreSQL, or PG_PROXY_URL and PG_PROXY_TOKEN for pg-proxy.'
  );
}

export async function closeDb() {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (mainPool) {
    await mainPool.end();
    mainPool = null;
  }
}
