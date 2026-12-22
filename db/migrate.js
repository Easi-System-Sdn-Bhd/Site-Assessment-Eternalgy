import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDbMode, getMainPool, hasMainDb, query } from './client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

function splitStatements(sqlText) {
  return sqlText
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function ensureSchema(run = query) {
  const sqlText = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const statements = splitStatements(sqlText);
  for (const stmt of statements) {
    await run(stmt);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  (async () => {
    try {
      console.log(`Initializing schema using mode: ${getDbMode()}`);
      await ensureSchema();
      const verify = await query(
        `SELECT table_schema, table_name
         FROM information_schema.tables
         WHERE table_schema = 'site_assessment'
         ORDER BY table_name`
      );
      console.log('Verified tables in site_assessment:', verify.rows.map((r) => `${r.table_schema}.${r.table_name}`).join(', '));
      if (hasMainDb()) {
        await ensureSchema((sql) => getMainPool().query(sql));
        console.log('Main database (MAIN_DATABASE_URL) schema is ready.');
      }
    } catch (err) {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    } finally {
      await closeDb();
    }
  })();
}
