// Moves photos and PDFs saved inside PostgreSQL by older versions into file storage.
// Each file is downloaded again and compared before its copy in PostgreSQL is cleared.
// Safe to stop and run again.
import { closeDb, query } from '../db/client.js';
import { ensureSchema } from '../db/migrate.js';
import { deleteFile, getFile, putFile } from '../storage/client.js';

const SOURCES = [
  { table: 'site_visit_photos', data: 'image_data', key: 'storage_key', mime: 'mime_type' },
  { table: 'site_visit_photos', data: 'marked_image_data', key: 'marked_storage_key', mime: 'marked_mime_type' },
  { table: 'site_visit_reports', data: 'pdf_data', key: 'storage_key', mime: 'mime_type' },
];

let moved = 0;
let failed = 0;

async function moveOne({ table, data, key, mime }, id) {
  const { rows } = await query(
    `SELECT file_name, ${mime} AS mime, encode(${data}, 'base64') AS b64
     FROM site_assessment.${table} WHERE id = $1 AND ${data} IS NOT NULL AND ${key} IS NULL`,
    [id]
  );
  if (!rows.length) return;
  const body = Buffer.from(rows[0].b64, 'base64');
  const newKey = await putFile(body, rows[0].file_name, rows[0].mime || 'application/octet-stream');
  let used = false;
  try {
    if (!(await getFile(newKey)).equals(body)) throw new Error('downloaded file does not match');
    const result = await query(
      `WITH moved AS (
         UPDATE site_assessment.${table} SET ${key} = $2, ${data} = NULL, updated_at = NOW()
         WHERE id = $1 AND ${data} IS NOT NULL AND ${key} IS NULL
         RETURNING visit_id
       )
       UPDATE site_assessment.site_visits SET updated_at = NOW() WHERE id IN (SELECT visit_id FROM moved)`,
      [id, newKey]
    );
    used = result.rowCount > 0;
  } finally {
    if (!used) await deleteFile(newKey).catch(() => {});
  }
  if (used) moved++;
}

try {
  await ensureSchema();
  for (const source of SOURCES) {
    const { rows } = await query(
      `SELECT id FROM site_assessment.${source.table} WHERE ${source.data} IS NOT NULL AND ${source.key} IS NULL ORDER BY created_at`
    );
    console.log(`${source.table}.${source.data}: ${rows.length} file(s) to move`);
    for (const { id } of rows) {
      try {
        await moveOne(source, id);
      } catch (err) {
        failed++;
        console.error(`Not moved, still in PostgreSQL: ${source.table} ${id}:`, err.message);
      }
    }
  }
  console.log(`Done: ${moved} moved, ${failed} failed.`);
  if (failed) process.exitCode = 1;
} finally {
  await closeDb();
}
