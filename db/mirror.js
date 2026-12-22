// Mirrors visits (with their photo and PDF records) from the primary database
// into the main database (MAIN_DATABASE_URL). File contents are in file storage,
// so only their storage keys are copied.
//
// The primary is the source of truth. A changed visit is copied in the
// background, so an unavailable main database never blocks saving. Anything
// missed is found by reconcile(), which compares updated_at on both sides.
import { getMainPool, hasMainDb, query } from './client.js';
import { ensureSchema } from './migrate.js';
import { linkReportsToInvoices } from './invoice.js';

const RETRY_MS = 30_000;
const RECONCILE_MS = 5 * 60_000;

const VISIT_COLUMNS = [
  'id', 'status', 'app_version', 'customer_name', 'phone', 'salesperson', 'visit_date', 'address',
  'property_type', 'tnb_bill', 'tnb_account', 'roof_type', 'roof_age', 'roof_leak', 'roof_repaired',
  'roof_replaced', 'obstruction', 'skylift_parking', 'overhead_cable', 'phase', 'upstairs_db',
  'system_type', 'inverter_location', 'cable_routing', 'risk_level', 'visit_start_time',
  'visit_completed_time', 'uploaded_at', 'form_data', 'invoice_uid', 'created_at', 'updated_at',
];
const CHILD_TABLES = [
  {
    name: 'site_visit_photos',
    columns: [
      'id', 'visit_id', 'category', 'file_name', 'mime_type', 'size_bytes', 'storage_key',
      'marked_mime_type', 'marked_size_bytes', 'marked_storage_key', 'quality', 'taken_at',
      'created_at', 'updated_at',
    ],
  },
  {
    name: 'site_visit_reports',
    columns: [
      'id', 'visit_id', 'kind', 'file_name', 'mime_type', 'size_bytes', 'page_count', 'storage_key',
      'created_at', 'updated_at',
    ],
  },
];

// Microsecond precision, independent of either server's time zone setting.
const STAMP = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS stamp`;

const dirty = new Set();
let lock = Promise.resolve();
let running = null;
let timer = null;
let stopped = false;
let needsReconcile = true;
let schemaReady = false;
let lastReconcileAt = 0;
let lastSyncedAt = null;
let lastOk = null;
let invoiceLinkError = null;

function runExclusive(fn) {
  const result = lock.then(fn);
  lock = result.catch(() => {});
  return result;
}

// Values travel as text so dates, JSON and microseconds are copied exactly.
function selectSql(table, columns) {
  const list = columns.map((c) => `${c}::text AS ${c}`);
  return `SELECT ${list.join(', ')} FROM site_assessment.${table} WHERE id = $1`;
}

function upsertSql(table, columns) {
  const values = columns.map((c, i) => `$${i + 1}`);
  const updates = columns.filter((c) => c !== 'id').map((c) => `${c} = EXCLUDED.${c}`);
  return `INSERT INTO site_assessment.${table} (${columns.join(', ')}) VALUES (${values.join(', ')})
    ON CONFLICT (id) DO UPDATE SET ${updates.join(', ')}`;
}

async function copyRow(client, table, columns, id) {
  const { rows } = await query(selectSql(table, columns), [id]);
  if (!rows.length) return false;
  await client.query(upsertSql(table, columns), columns.map((c) => rows[0][c]));
  return true;
}

async function syncVisit(visitId) {
  const client = await getMainPool().connect();
  let failure = null;
  try {
    await client.query('BEGIN');
    // The visit is read before its children: a later change bumps updated_at and is picked up again.
    if (await copyRow(client, 'site_visits', VISIT_COLUMNS, visitId)) {
      for (const { name, columns } of CHILD_TABLES) {
        const listSql = `SELECT id, ${STAMP} FROM site_assessment.${name} WHERE visit_id = $1`;
        const source = (await query(listSql, [visitId])).rows;
        const target = new Map((await client.query(listSql, [visitId])).rows.map((r) => [r.id, r.stamp]));
        for (const row of source) {
          if (target.get(row.id) !== row.stamp) await copyRow(client, name, columns, row.id);
        }
        await client.query(
          `DELETE FROM site_assessment.${name} WHERE visit_id = $1 AND id <> ALL($2::text[])`,
          [visitId, source.map((r) => r.id)]
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    failure = err;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(failure || undefined);
  }
}

async function ensureMainSchema() {
  if (schemaReady) return;
  await ensureSchema((sql) => getMainPool().query(sql));
  schemaReady = true;
}

async function reconcile() {
  const sql = `SELECT id, ${STAMP} FROM site_assessment.site_visits`;
  const source = (await query(sql)).rows;
  const target = new Map((await getMainPool().query(sql)).rows.map((r) => [r.id, r.stamp]));
  // Visits found only in the main database are left alone, never deleted here.
  for (const row of source) {
    if (target.get(row.id) !== row.stamp) dirty.add(row.id);
  }
  needsReconcile = false;
  lastReconcileAt = Date.now();
}

async function runPass() {
  let ok = true;
  try {
    await ensureMainSchema();
    if (needsReconcile || Date.now() - lastReconcileAt >= RECONCILE_MS) await reconcile();
  } catch (err) {
    console.error('Main DB sync unavailable, will retry:', err.message || err.code);
    lastOk = false;
    return false;
  }

  const failed = new Set();
  while (!stopped) {
    const id = [...dirty].find((v) => !failed.has(v));
    if (id === undefined) break;
    dirty.delete(id);
    try {
      await runExclusive(() => syncVisit(id));
      lastSyncedAt = new Date().toISOString();
    } catch (err) {
      ok = false;
      dirty.add(id);
      failed.add(id);
      console.error(`Main DB sync failed for visit ${id}, will retry:`, err.message || err.code);
      // No SQLSTATE means the connection failed, so the remaining visits would fail too.
      if (!/^[0-9A-Z]{5}$/.test(err.code || '')) break;
    }
  }
  // Reported on its own: a failed invoice link never counts as a failed copy. Tried again next pass.
  try {
    await runExclusive(linkReportsToInvoices);
    invoiceLinkError = null;
  } catch (err) {
    invoiceLinkError = err.message || err.code;
    console.error('Linking reports to invoices failed, will retry:', invoiceLinkError);
  }
  lastOk = ok;
  return ok;
}

function schedule(ms) {
  clearTimeout(timer);
  if (stopped) return;
  timer = setTimeout(kick, ms);
  timer.unref();
}

function kick() {
  if (running || stopped) return;
  clearTimeout(timer);
  running = runPass()
    .catch((err) => {
      console.error('Main DB sync error:', err);
      return false;
    })
    .then((ok) => {
      running = null;
      if (ok && dirty.size) kick();
      else schedule(ok ? RECONCILE_MS : RETRY_MS);
    });
}

export function startMirror() {
  if (hasMainDb()) kick();
}

/** Queue a visit to be copied to the main database. Returns immediately. */
export function mirrorVisit(visitId) {
  if (!hasMainDb()) return;
  dirty.add(visitId);
  // After a failure, wait for the scheduled retry instead of retrying on every save.
  if (lastOk !== false) kick();
}

/**
 * Delete a visit from both databases. The main copy goes first: if that fails nothing
 * is deleted and the user can retry, so no orphan is left behind in the main database.
 */
export async function deleteVisitEverywhere(visitId) {
  const sql = 'DELETE FROM site_assessment.site_visits WHERE id = $1';
  if (!hasMainDb()) return query(sql, [visitId]);
  return runExclusive(async () => {
    try {
      await ensureMainSchema();
      await getMainPool().query(sql, [visitId]);
    } catch (err) {
      console.error(`Main DB delete failed for visit ${visitId}:`, err.message || err.code);
      throw new Error('Main database is unavailable, nothing was deleted. Please try again.');
    }
    try {
      const result = await query(sql, [visitId]);
      kick(); // removes the deleted report's link from its invoice
      return result;
    } catch (err) {
      mirrorVisit(visitId);
      throw err;
    }
  });
}

export function getMirrorStatus() {
  if (!hasMainDb()) return { configured: false };
  return { configured: true, ok: lastOk, pending: dirty.size, lastSyncedAt, invoiceLinkError };
}

/** Stop syncing after the visit in progress. Anything left is reconciled on next start. */
export async function stopMirror() {
  stopped = true;
  clearTimeout(timer);
  await running;
}
