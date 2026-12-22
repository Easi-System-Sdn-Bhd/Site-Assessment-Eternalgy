// Checks the real file storage: gateway health, then upload, download, SHA-256 compare, delete.
import { createHash, randomBytes } from 'node:crypto';
import { deleteFile, getFile, putFile } from '../storage/client.js';

const ENDPOINT = process.env.ETER_DRIVE_S3_ENDPOINT || 'https://eter-drive-api-production.up.railway.app';
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function checkHealth() {
  const token = process.env.ETER_DRIVE_HEALTHSCAN_TOKEN;
  if (!token) return console.log('SKIP  health check (ETER_DRIVE_HEALTHSCAN_TOKEN is not set)');
  const res = await fetch(`${ENDPOINT}/extra/health-scan`, {
    headers: { 'X-Healthscan-Token': token },
    signal: AbortSignal.timeout(180_000),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status !== 200 || body.status !== 'healthy') throw new Error(`Health check: HTTP ${res.status}, status ${body.status}`);
  console.log('PASS  health check');
}

async function roundTrip(label, size) {
  const body = randomBytes(size);
  const started = Date.now();
  const key = await putFile(body, 'storage-check.bin', 'application/octet-stream');
  const uploadedMs = Date.now() - started;
  try {
    if (sha256(await getFile(key)) !== sha256(body)) throw new Error(`${label}: SHA-256 does not match`);
  } finally {
    await deleteFile(key);
  }
  console.log(`PASS  ${label}: uploaded in ${(uploadedMs / 1000).toFixed(1)}s, SHA-256 matches, deleted`);
}

try {
  await checkHealth();
  await roundTrip('small file (1 KB)', 1024);
  await roundTrip('photo size (1 MB)', 1024 ** 2);
  await roundTrip('PDF size (15 MB)', 15 * 1024 ** 2);
  console.log('File storage is working.');
} catch (err) {
  console.error('FAIL ', err.message);
  process.exitCode = 1;
}
