// File storage: the Railway volume mounted at /storage.
// Photos and PDFs live here; the databases keep only the file key.
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH || '/storage');
const APP_PREFIX = 'site-assessment';

const filePath = (key) => path.join(ROOT, String(key));

export function isStorageConfigured() {
  return true;
}

/** Unique for every upload, so a key is never reused. */
function newKey(fileName) {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '/');
  const safeName = String(fileName || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-100);
  return `${APP_PREFIX}/${day}/${randomUUID()}-${safeName}`;
}

/** Write a buffer to the volume, confirm the stored size, and return the new key. */
export async function putFile(body, fileName) {
  const key = newKey(fileName);
  const target = filePath(key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
  const { size } = await stat(target);
  if (size !== body.length) console.error(`Stored size of ${key} is ${size}, expected ${body.length}`);
  return key;
}

export async function getFile(key) {
  try {
    return await readFile(filePath(key));
  } catch (cause) {
    console.error(`Could not read file ${key}:`, cause.message);
    const err = new Error('File not found in storage.', { cause });
    err.status = cause.code === 'ENOENT' ? 404 : 500;
    throw err;
  }
}

export async function deleteFile(key) {
  await rm(filePath(key), { force: true });
}

/** Delete files no longer referenced by the database, in the background. Failures are only logged. */
export async function deleteFiles(keys) {
  for (const key of keys) {
    if (!key) continue;
    try {
      await deleteFile(key);
    } catch (err) {
      console.error(`Could not delete unused file ${key}:`, err.message);
    }
  }
}
