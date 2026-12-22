// File storage: eter-drive-api, an S3-compatible gateway. Server-side only.
// Photos and PDFs live here; the databases keep only the object key.
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';

const ENDPOINT = process.env.ETER_DRIVE_S3_ENDPOINT || 'https://eter-drive-api-production.up.railway.app';
const BUCKET = process.env.ETER_DRIVE_S3_BUCKET || 'video';
const APP_PREFIX = 'site-assessment';
const RETRY_DELAYS_MS = [1000, 2000, 4000];

let client = null;

export function isStorageConfigured() {
  return Boolean(process.env.ETER_DRIVE_S3_ACCESS_KEY_ID && process.env.ETER_DRIVE_S3_SECRET_ACCESS_KEY);
}

function getClient() {
  if (client) return client;
  if (!isStorageConfigured()) {
    const err = new Error('File storage is not configured. Set ETER_DRIVE_S3_ACCESS_KEY_ID and ETER_DRIVE_S3_SECRET_ACCESS_KEY.');
    err.status = 503;
    throw err;
  }
  client = new S3Client({
    endpoint: ENDPOINT,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.ETER_DRIVE_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.ETER_DRIVE_S3_SECRET_ACCESS_KEY,
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 1, // retries are handled below: the SDK does not retry 403
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 15_000,
      requestTimeout: 10 * 60_000, // uploads can take minutes
      throwOnRequestTimeout: true,
    }),
  });
  return client;
}

async function withRetry(label, fn, extraStatuses = []) {
  const s3 = getClient();
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(s3);
    } catch (cause) {
      const status = cause?.$metadata?.httpStatusCode;
      // No status means the connection failed or timed out.
      const retryable = !status || status === 403 || status === 429 || status >= 500 || extraStatuses.includes(status);
      if (retryable && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      const err = new Error(`File storage ${label} failed (${status || cause.code || cause.name}). Please try again.`, { cause });
      err.status = status === 404 ? 404 : 502;
      throw err;
    }
  }
}

/** Unique for every upload: the gateway has no versioning, so a key is never reused. */
function newKey(fileName) {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '/');
  const safeName = String(fileName || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-100);
  return `${APP_PREFIX}/${day}/${randomUUID()}-${safeName}`;
}

/** Upload a buffer, confirm the stored size, and return the new object key. */
export async function putFile(body, fileName, contentType) {
  const key = newKey(fileName);
  await withRetry('upload', (s3) =>
    s3.send(new PutObjectCommand({
      Bucket: BUCKET, Key: key, Body: body, ContentLength: body.length, ContentType: contentType,
    }))
  );
  const head = await withRetry('check', (s3) => s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })), [404]);
  if (head.ContentLength !== body.length) {
    deleteFiles([key]);
    const err = new Error('File storage returned the wrong file size. Please try again.');
    err.status = 502;
    throw err;
  }
  return key;
}

export async function getFile(key) {
  return withRetry('download', async (s3) => {
    const out = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    return Buffer.from(await out.Body.transformToByteArray());
  });
}

export async function deleteFile(key) {
  await withRetry('delete', (s3) => s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })));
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
