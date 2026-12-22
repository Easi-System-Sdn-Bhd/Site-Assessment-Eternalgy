import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDbMode, query } from './db/client.js';
import { ensureSchema } from './db/migrate.js';
import { deleteVisitEverywhere, getMirrorStatus, mirrorVisit, startMirror, stopMirror } from './db/mirror.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));

/* ---------- Helpers ---------- */
function toNullableText(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function toNullableDate(v) {
  const s = toNullableText(v);
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function toNullableNumeric(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toNullableTimestamp(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const d = new Date(Number(s));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normStatus(s) {
  return s === 'complete' || s === 'completed' ? 'complete' : 'draft';
}

function normRisk(r) {
  if (!r) return null;
  const up = String(r).trim().toUpperCase();
  return up === 'GREEN' || up === 'YELLOW' || up === 'RED' ? up : null;
}

function stripDataUrlPrefix(b64) {
  const s = String(b64 || '').trim();
  const idx = s.indexOf('base64,');
  return idx >= 0 ? s.slice(idx + 7).replace(/\s+/g, '') : s.replace(/\s+/g, '');
}

function mapVisitRow(r) {
  const hasInternalPdf = Boolean(r.has_internal_pdf);
  return {
    id: r.id,
    status: r.status,
    appVersion: r.app_version,
    riskLevel: r.risk_level,
    photoCount: Number(r.photo_count || 0),
    hasInternalPdf,
    internalPdfUrl: hasInternalPdf ? `/api/visits/${encodeURIComponent(r.id)}/reports/internal/pdf` : null,
    internalPdfName: r.internal_pdf_name || null,
    internalPdfSizeBytes: r.internal_pdf_size_bytes != null ? Number(r.internal_pdf_size_bytes) : null,
    data: r.form_data || {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapReportRow(r) {
  return {
    id: r.id,
    visitId: r.visit_id,
    kind: r.kind,
    fileName: r.file_name,
    mimeType: r.mime_type,
    sizeBytes: Number(r.size_bytes || 0),
    pageCount: Number(r.page_count || 0),
    url: `/api/visits/${encodeURIComponent(r.visit_id)}/reports/${encodeURIComponent(r.kind)}/pdf`,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapPhotoRow(r) {
  const hasMarked = Boolean(r.has_marked);
  const updatedMs = r.updated_at ? new Date(r.updated_at).getTime() : Date.now();
  return {
    id: r.id,
    recordId: r.visit_id,
    category: r.category,
    name: r.file_name,
    mimeType: r.mime_type,
    sizeBytes: Number(r.size_bytes || 0),
    markedMimeType: r.marked_mime_type || null,
    markedSizeBytes: r.marked_size_bytes != null ? Number(r.marked_size_bytes) : null,
    hasMarked,
    quality: r.quality || null,
    takenAt: r.taken_at ? new Date(r.taken_at).getTime() : null,
    createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    url: `/api/photos/${encodeURIComponent(r.id)}/image`,
    markedUrl: hasMarked ? `/api/photos/${encodeURIComponent(r.id)}/marked?v=${encodeURIComponent(updatedMs)}` : null,
  };
}

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/* ---------- API Routes ---------- */
app.get('/api/health', asyncRoute(async (req, res) => {
  const result = await query('SELECT NOW() AS now');
  res.json({
    ok: true,
    dbMode: getDbMode(),
    dbTime: result.rows[0]?.now || null,
    schema: 'site_assessment',
    mainDb: getMirrorStatus(),
  });
}));

app.get('/api/visits', asyncRoute(async (req, res) => {
  const q = toNullableText(req.query.q);
  const statusFilter = req.query.status ? normStatus(req.query.status) : null;
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 200;

  const where = [];
  const params = [];

  if (statusFilter) {
    params.push(statusFilter);
    where.push(`v.status = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    const p = `$${params.length}`;
    where.push(`(
      COALESCE(v.customer_name, '') ILIKE ${p}
      OR COALESCE(v.phone, '') ILIKE ${p}
      OR COALESCE(v.address, '') ILIKE ${p}
      OR COALESCE(v.salesperson, '') ILIKE ${p}
    )`);
  }

  params.push(limit);
  const limitParam = `$${params.length}`;
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const sql = `
    SELECT
      v.id,
      v.status,
      v.app_version,
      v.risk_level,
      v.form_data,
      v.created_at,
      v.updated_at,
      COALESCE(p.cnt, 0) AS photo_count,
      EXISTS(SELECT 1 FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = v.id AND rp.kind = 'internal') AS has_internal_pdf,
      (SELECT rp.file_name FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = v.id AND rp.kind = 'internal' LIMIT 1) AS internal_pdf_name,
      (SELECT rp.size_bytes FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = v.id AND rp.kind = 'internal' LIMIT 1) AS internal_pdf_size_bytes
    FROM site_assessment.site_visits v
    LEFT JOIN (
      SELECT visit_id, COUNT(*)::int AS cnt
      FROM site_assessment.site_visit_photos
      GROUP BY visit_id
    ) p ON p.visit_id = v.id
    ${whereClause}
    ORDER BY v.updated_at DESC
    LIMIT ${limitParam}
  `;

  const result = await query(sql, params);
  res.json({ records: result.rows.map(mapVisitRow) });
}));

app.get('/api/visits/:id', asyncRoute(async (req, res) => {
  const id = toNullableText(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid visit id' });

  const result = await query(
    `SELECT
      v.id,
      v.status,
      v.app_version,
      v.risk_level,
      v.form_data,
      v.created_at,
      v.updated_at,
      (SELECT COUNT(*)::int FROM site_assessment.site_visit_photos p WHERE p.visit_id = v.id) AS photo_count,
      EXISTS(SELECT 1 FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = v.id AND rp.kind = 'internal') AS has_internal_pdf,
      (SELECT rp.file_name FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = v.id AND rp.kind = 'internal' LIMIT 1) AS internal_pdf_name,
      (SELECT rp.size_bytes FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = v.id AND rp.kind = 'internal' LIMIT 1) AS internal_pdf_size_bytes
     FROM site_assessment.site_visits v
     WHERE v.id = $1`,
    [id]
  );

  if (!result.rows.length) return res.status(404).json({ error: 'Visit not found' });
  res.json({ record: mapVisitRow(result.rows[0]) });
}));

app.put('/api/visits/:id', asyncRoute(async (req, res) => {
  const id = toNullableText(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid visit id' });

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const d = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : {};

  const statusVal = normStatus(body.status);
  const appVersion = toNullableText(body.appVersion) || 'V8.9';
  const riskLevel = normRisk(body.riskLevel);

  const params = [
    id,                                       // $1
    statusVal,                                // $2
    appVersion,                               // $3
    toNullableText(d.customerName),           // $4
    toNullableText(d.phone),                  // $5
    toNullableText(d.salesperson),            // $6
    toNullableDate(d.visitDate),              // $7
    toNullableText(d.address),                // $8
    toNullableText(d.propertyType),           // $9
    toNullableNumeric(d.tnbBill),             // $10
    toNullableText(d.tnbAccount),             // $11
    toNullableText(d.roofType),               // $12
    toNullableText(d.roofAge),                // $13
    toNullableText(d.roofLeak),               // $14
    toNullableText(d.roofRepaired),           // $15
    toNullableText(d.roofReplaced),           // $16
    toNullableText(d.obstruction),            // $17
    toNullableText(d.skyliftParking),         // $18
    toNullableText(d.overheadCable),          // $19
    toNullableText(d.phase),                  // $20
    toNullableText(d.upstairsDb),             // $21
    toNullableText(d.systemType),             // $22
    toNullableText(d.inverterLocation),       // $23
    toNullableText(d.cableRouting),           // $24
    riskLevel,                                // $25
    toNullableTimestamp(d.visitStartTime),    // $26
    toNullableTimestamp(d.visitCompletedTime),// $27
    toNullableTimestamp(d.uploadedAt),        // $28
    JSON.stringify(d),                        // $29
  ];

  const sql = `
    INSERT INTO site_assessment.site_visits (
      id, status, app_version,
      customer_name, phone, salesperson, visit_date, address, property_type,
      tnb_bill, tnb_account,
      roof_type, roof_age, roof_leak, roof_repaired, roof_replaced, obstruction,
      skylift_parking, overhead_cable,
      phase, upstairs_db, system_type, inverter_location, cable_routing,
      risk_level, visit_start_time, visit_completed_time, uploaded_at,
      form_data, created_at, updated_at
    ) VALUES (
      $1, $2, $3,
      $4, $5, $6, $7, $8, $9,
      $10, $11,
      $12, $13, $14, $15, $16, $17,
      $18, $19,
      $20, $21, $22, $23, $24,
      $25, $26, $27, $28,
      $29::jsonb, NOW(), NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status,
      app_version = EXCLUDED.app_version,
      customer_name = EXCLUDED.customer_name,
      phone = EXCLUDED.phone,
      salesperson = EXCLUDED.salesperson,
      visit_date = EXCLUDED.visit_date,
      address = EXCLUDED.address,
      property_type = EXCLUDED.property_type,
      tnb_bill = EXCLUDED.tnb_bill,
      tnb_account = EXCLUDED.tnb_account,
      roof_type = EXCLUDED.roof_type,
      roof_age = EXCLUDED.roof_age,
      roof_leak = EXCLUDED.roof_leak,
      roof_repaired = EXCLUDED.roof_repaired,
      roof_replaced = EXCLUDED.roof_replaced,
      obstruction = EXCLUDED.obstruction,
      skylift_parking = EXCLUDED.skylift_parking,
      overhead_cable = EXCLUDED.overhead_cable,
      phase = EXCLUDED.phase,
      upstairs_db = EXCLUDED.upstairs_db,
      system_type = EXCLUDED.system_type,
      inverter_location = EXCLUDED.inverter_location,
      cable_routing = EXCLUDED.cable_routing,
      risk_level = EXCLUDED.risk_level,
      visit_start_time = EXCLUDED.visit_start_time,
      visit_completed_time = EXCLUDED.visit_completed_time,
      uploaded_at = EXCLUDED.uploaded_at,
      form_data = EXCLUDED.form_data,
      updated_at = NOW()
    RETURNING
      id, status, app_version, risk_level, form_data, created_at, updated_at,
      (SELECT COUNT(*)::int FROM site_assessment.site_visit_photos p WHERE p.visit_id = site_assessment.site_visits.id) AS photo_count,
      EXISTS(SELECT 1 FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = site_assessment.site_visits.id AND rp.kind = 'internal') AS has_internal_pdf,
      (SELECT rp.file_name FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = site_assessment.site_visits.id AND rp.kind = 'internal' LIMIT 1) AS internal_pdf_name,
      (SELECT rp.size_bytes FROM site_assessment.site_visit_reports rp WHERE rp.visit_id = site_assessment.site_visits.id AND rp.kind = 'internal' LIMIT 1) AS internal_pdf_size_bytes
  `;

  const result = await query(sql, params);
  mirrorVisit(id);
  res.json({ record: mapVisitRow(result.rows[0]) });
}));

app.delete('/api/visits/:id', asyncRoute(async (req, res) => {
  const id = toNullableText(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid visit id' });

  const result = await deleteVisitEverywhere(id);
  res.json({ ok: true, deleted: result.rowCount > 0 });
}));

/* ---------- PDF Reports ---------- */
app.get('/api/visits/:id/reports', asyncRoute(async (req, res) => {
  const visitId = toNullableText(req.params.id);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });

  const result = await query(
    `SELECT id, visit_id, kind, file_name, mime_type, size_bytes, page_count, created_at, updated_at
     FROM site_assessment.site_visit_reports
     WHERE visit_id = $1
     ORDER BY updated_at DESC`,
    [visitId]
  );

  res.json({ reports: result.rows.map(mapReportRow) });
}));

app.put(
  '/api/visits/:id/reports/:kind',
  express.raw({ type: 'application/pdf', limit: '50mb' }),
  asyncRoute(async (req, res) => {
    const visitId = toNullableText(req.params.id);
    const kind = String(req.params.kind || '').trim().toLowerCase();
    if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });
    if (kind !== 'internal' && kind !== 'customer') {
      return res.status(400).json({ error: 'Invalid report kind' });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Empty PDF body' });
    }

    let rawName = String(req.headers['x-file-name'] || '');
    try {
      rawName = decodeURIComponent(rawName);
    } catch {
      // keep rawName as-is if not valid URI encoding
    }
    const fileName = toNullableText(rawName) || `${kind}_report.pdf`;
    const pageCount = Math.max(0, parseInt(String(req.headers['x-page-count'] || '0'), 10) || 0);
    const reportId = `${visitId}:${kind}`;

    await query(
      `INSERT INTO site_assessment.site_visits (id, status, form_data)
       VALUES ($1, 'draft', '{}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [visitId]
    );

    const isDirectPg = getDbMode() === 'pg';
    const pdfParam = isDirectPg ? req.body : req.body.toString('base64');
    const sql = isDirectPg
      ? `INSERT INTO site_assessment.site_visit_reports (
          id, visit_id, kind, file_name, mime_type, size_bytes, page_count, pdf_data, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, 'application/pdf', octet_length($6::bytea), $5, $6::bytea, NOW(), NOW()
        )
        ON CONFLICT (visit_id, kind) DO UPDATE SET
          file_name = EXCLUDED.file_name,
          size_bytes = EXCLUDED.size_bytes,
          page_count = EXCLUDED.page_count,
          pdf_data = EXCLUDED.pdf_data,
          updated_at = NOW()
        RETURNING id, visit_id, kind, file_name, mime_type, size_bytes, page_count, created_at, updated_at`
      : `INSERT INTO site_assessment.site_visit_reports (
          id, visit_id, kind, file_name, mime_type, size_bytes, page_count, pdf_data, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, 'application/pdf', octet_length(decode($6, 'base64')), $5, decode($6, 'base64'), NOW(), NOW()
        )
        ON CONFLICT (visit_id, kind) DO UPDATE SET
          file_name = EXCLUDED.file_name,
          size_bytes = EXCLUDED.size_bytes,
          page_count = EXCLUDED.page_count,
          pdf_data = EXCLUDED.pdf_data,
          updated_at = NOW()
        RETURNING id, visit_id, kind, file_name, mime_type, size_bytes, page_count, created_at, updated_at`;

    const result = await query(sql, [reportId, visitId, kind, fileName, pageCount, pdfParam]);

    if (kind === 'internal') {
      await query(
        `UPDATE site_assessment.site_visits
         SET
           uploaded_at = NOW(),
           form_data = jsonb_set(
             COALESCE(form_data, '{}'::jsonb),
             '{uploadedAt}',
             to_jsonb(to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
             true
           ),
           updated_at = NOW()
         WHERE id = $1`,
        [visitId]
      );
    } else {
      await query('UPDATE site_assessment.site_visits SET updated_at = NOW() WHERE id = $1', [visitId]);
    }

    mirrorVisit(visitId);
    res.json({ report: mapReportRow(result.rows[0]) });
  })
);

app.get('/api/visits/:id/reports/:kind/pdf', asyncRoute(async (req, res) => {
  const visitId = toNullableText(req.params.id);
  const kind = String(req.params.kind || '').trim().toLowerCase();
  if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });
  if (kind !== 'internal' && kind !== 'customer') {
    return res.status(400).json({ error: 'Invalid report kind' });
  }

  const isDirectPg = getDbMode() === 'pg';
  const result = await query(
    isDirectPg
      ? `SELECT file_name, mime_type, pdf_data
         FROM site_assessment.site_visit_reports
         WHERE visit_id = $1 AND kind = $2`
      : `SELECT file_name, mime_type, encode(pdf_data, 'base64') AS b64
         FROM site_assessment.site_visit_reports
         WHERE visit_id = $1 AND kind = $2`,
    [visitId, kind]
  );

  if (!result.rows.length) {
    return res.status(404).json({ error: 'PDF report not found' });
  }

  const row = result.rows[0];
  const buf = isDirectPg ? row.pdf_data : (row.b64 ? Buffer.from(row.b64, 'base64') : null);
  if (!buf || !buf.length) {
    return res.status(404).json({ error: 'PDF report not found' });
  }

  const safeName = String(row.file_name || `${kind}_report.pdf`).replace(/["\\\r\n]/g, '_');
  res.setHeader('Content-Type', row.mime_type || 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.send(buf);
}));

app.get('/api/visits/:id/photos', asyncRoute(async (req, res) => {
  const visitId = toNullableText(req.params.id);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });

  const result = await query(
    `SELECT
      id,
      visit_id,
      category,
      file_name,
      mime_type,
      size_bytes,
      marked_mime_type,
      marked_size_bytes,
      (marked_image_data IS NOT NULL) AS has_marked,
      quality,
      taken_at,
      created_at,
      updated_at
     FROM site_assessment.site_visit_photos
     WHERE visit_id = $1
     ORDER BY created_at ASC`,
    [visitId]
  );

  res.json({ photos: result.rows.map(mapPhotoRow) });
}));

app.post('/api/visits/:id/photos', asyncRoute(async (req, res) => {
  const visitId = toNullableText(req.params.id);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const photoId = toNullableText(body.id);
  const category = toNullableText(body.category);
  const fileName = toNullableText(body.name) || 'photo.jpg';
  const mimeType = toNullableText(body.mimeType) || 'image/jpeg';
  const imageBase64 = stripDataUrlPrefix(body.imageBase64);
  const takenAt = toNullableTimestamp(body.takenAt);
  const qualityJson = body.quality && typeof body.quality === 'object' ? JSON.stringify(body.quality) : null;

  if (!photoId || !category || !imageBase64) {
    return res.status(400).json({ error: 'id, category, and imageBase64 are required' });
  }

  // Ensure parent visit exists to prevent FK violation during early photo uploads
  await query(
    `INSERT INTO site_assessment.site_visits (id, status, form_data)
     VALUES ($1, 'draft', '{}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [visitId]
  );

  const result = await query(
    `INSERT INTO site_assessment.site_visit_photos (
      id, visit_id, category, file_name, mime_type,
      size_bytes, image_data, quality, taken_at, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5,
      octet_length(decode($6, 'base64')),
      decode($6, 'base64'),
      $7::jsonb,
      $8,
      NOW(),
      NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      visit_id = EXCLUDED.visit_id,
      category = EXCLUDED.category,
      file_name = EXCLUDED.file_name,
      mime_type = EXCLUDED.mime_type,
      size_bytes = EXCLUDED.size_bytes,
      image_data = EXCLUDED.image_data,
      quality = EXCLUDED.quality,
      taken_at = EXCLUDED.taken_at,
      updated_at = NOW()
    RETURNING
      id, visit_id, category, file_name, mime_type, size_bytes,
      marked_mime_type, marked_size_bytes,
      (marked_image_data IS NOT NULL) AS has_marked,
      quality, taken_at, created_at, updated_at`,
    [photoId, visitId, category, fileName, mimeType, imageBase64, qualityJson, takenAt]
  );

  await query('UPDATE site_assessment.site_visits SET updated_at = NOW() WHERE id = $1', [visitId]);

  mirrorVisit(visitId);
  res.status(201).json({ photo: mapPhotoRow(result.rows[0]) });
}));

app.put('/api/photos/:photoId/marked', asyncRoute(async (req, res) => {
  const photoId = toNullableText(req.params.photoId);
  if (!photoId) return res.status(400).json({ error: 'Invalid photo id' });

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const mimeType = toNullableText(body.mimeType) || 'image/jpeg';
  const markedBase64 = stripDataUrlPrefix(body.markedImageBase64);

  if (!markedBase64) {
    return res.status(400).json({ error: 'markedImageBase64 is required' });
  }

  const result = await query(
    `UPDATE site_assessment.site_visit_photos
     SET
       marked_image_data = decode($2, 'base64'),
       marked_mime_type = $3,
       marked_size_bytes = octet_length(decode($2, 'base64')),
       updated_at = NOW()
     WHERE id = $1
     RETURNING
       id, visit_id, category, file_name, mime_type, size_bytes,
       marked_mime_type, marked_size_bytes,
       (marked_image_data IS NOT NULL) AS has_marked,
       quality, taken_at, created_at, updated_at`,
    [photoId, markedBase64, mimeType]
  );

  if (!result.rows.length) return res.status(404).json({ error: 'Photo not found' });

  const photo = mapPhotoRow(result.rows[0]);
  await query('UPDATE site_assessment.site_visits SET updated_at = NOW() WHERE id = $1', [photo.recordId]);
  mirrorVisit(photo.recordId);
  res.json({ photo });
}));

app.get('/api/photos/:photoId/image', asyncRoute(async (req, res) => {
  const photoId = toNullableText(req.params.photoId);
  if (!photoId) return res.status(400).json({ error: 'Invalid photo id' });

  const result = await query(
    `SELECT mime_type, encode(image_data, 'base64') AS b64
     FROM site_assessment.site_visit_photos
     WHERE id = $1`,
    [photoId]
  );

  if (!result.rows.length || !result.rows[0].b64) {
    return res.status(404).json({ error: 'Photo not found' });
  }

  const buf = Buffer.from(result.rows[0].b64, 'base64');
  res.setHeader('Content-Type', result.rows[0].mime_type || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.send(buf);
}));

app.get('/api/photos/:photoId/marked', asyncRoute(async (req, res) => {
  const photoId = toNullableText(req.params.photoId);
  if (!photoId) return res.status(400).json({ error: 'Invalid photo id' });

  const result = await query(
    `SELECT marked_mime_type, encode(marked_image_data, 'base64') AS b64
     FROM site_assessment.site_visit_photos
     WHERE id = $1 AND marked_image_data IS NOT NULL`,
    [photoId]
  );

  if (!result.rows.length || !result.rows[0].b64) {
    return res.status(404).json({ error: 'Marked photo not found' });
  }

  const buf = Buffer.from(result.rows[0].b64, 'base64');
  res.setHeader('Content-Type', result.rows[0].marked_mime_type || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.send(buf);
}));

app.delete('/api/photos/:photoId', asyncRoute(async (req, res) => {
  const photoId = toNullableText(req.params.photoId);
  if (!photoId) return res.status(400).json({ error: 'Invalid photo id' });

  const result = await query(
    'DELETE FROM site_assessment.site_visit_photos WHERE id = $1 RETURNING visit_id',
    [photoId]
  );

  if (result.rows.length) {
    await query('UPDATE site_assessment.site_visits SET updated_at = NOW() WHERE id = $1', [
      result.rows[0].visit_id,
    ]);
    mirrorVisit(result.rows[0].visit_id);
  }

  res.json({ ok: true, deleted: result.rowCount > 0 });
}));

/* ---------- PDF Reports ---------- */
app.get('/api/visits/:id/reports', asyncRoute(async (req, res) => {
  const visitId = toNullableText(req.params.id);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });

  const result = await query(
    `SELECT id, visit_id, kind, file_name, mime_type, size_bytes, page_count, created_at, updated_at
     FROM site_assessment.site_visit_reports
     WHERE visit_id = $1
     ORDER BY updated_at DESC`,
    [visitId]
  );

  res.json({ reports: result.rows.map(mapReportRow) });
}));

app.put(
  '/api/visits/:id/reports/:kind',
  express.raw({ type: 'application/pdf', limit: '50mb' }),
  asyncRoute(async (req, res) => {
    const visitId = toNullableText(req.params.id);
    const kind = String(req.params.kind || '').trim().toLowerCase();
    if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });
    if (kind !== 'internal' && kind !== 'customer') {
      return res.status(400).json({ error: 'Invalid report kind' });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Empty PDF body' });
    }

    let rawName = String(req.headers['x-file-name'] || '');
    try {
      rawName = decodeURIComponent(rawName);
    } catch {
      // keep rawName as-is if not valid URI encoding
    }
    const fileName = toNullableText(rawName) || `${kind}_report.pdf`;
    const pageCount = Math.max(0, parseInt(String(req.headers['x-page-count'] || '0'), 10) || 0);
    const reportId = `${visitId}:${kind}`;

    await query(
      `INSERT INTO site_assessment.site_visits (id, status, form_data)
       VALUES ($1, 'draft', '{}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [visitId]
    );

    const isDirectPg = getDbMode() === 'pg';
    const pdfParam = isDirectPg ? req.body : req.body.toString('base64');
    const sql = isDirectPg
      ? `INSERT INTO site_assessment.site_visit_reports (
          id, visit_id, kind, file_name, mime_type, size_bytes, page_count, pdf_data, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, 'application/pdf', octet_length($6::bytea), $5, $6::bytea, NOW(), NOW()
        )
        ON CONFLICT (visit_id, kind) DO UPDATE SET
          file_name = EXCLUDED.file_name,
          size_bytes = EXCLUDED.size_bytes,
          page_count = EXCLUDED.page_count,
          pdf_data = EXCLUDED.pdf_data,
          updated_at = NOW()
        RETURNING id, visit_id, kind, file_name, mime_type, size_bytes, page_count, created_at, updated_at`
      : `INSERT INTO site_assessment.site_visit_reports (
          id, visit_id, kind, file_name, mime_type, size_bytes, page_count, pdf_data, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, 'application/pdf', octet_length(decode($6, 'base64')), $5, decode($6, 'base64'), NOW(), NOW()
        )
        ON CONFLICT (visit_id, kind) DO UPDATE SET
          file_name = EXCLUDED.file_name,
          size_bytes = EXCLUDED.size_bytes,
          page_count = EXCLUDED.page_count,
          pdf_data = EXCLUDED.pdf_data,
          updated_at = NOW()
        RETURNING id, visit_id, kind, file_name, mime_type, size_bytes, page_count, created_at, updated_at`;

    const result = await query(sql, [reportId, visitId, kind, fileName, pageCount, pdfParam]);

    if (kind === 'internal') {
      await query(
        `UPDATE site_assessment.site_visits
         SET
           uploaded_at = NOW(),
           form_data = jsonb_set(
             COALESCE(form_data, '{}'::jsonb),
             '{uploadedAt}',
             to_jsonb(to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
             true
           ),
           updated_at = NOW()
         WHERE id = $1`,
        [visitId]
      );
    } else {
      await query('UPDATE site_assessment.site_visits SET updated_at = NOW() WHERE id = $1', [visitId]);
    }

    mirrorVisit(visitId);
    res.json({ report: mapReportRow(result.rows[0]) });
  })
);

app.get('/api/visits/:id/reports/:kind/pdf', asyncRoute(async (req, res) => {
  const visitId = toNullableText(req.params.id);
  const kind = String(req.params.kind || '').trim().toLowerCase();
  if (!visitId) return res.status(400).json({ error: 'Invalid visit id' });
  if (kind !== 'internal' && kind !== 'customer') {
    return res.status(400).json({ error: 'Invalid report kind' });
  }

  const isDirectPg = getDbMode() === 'pg';
  const result = await query(
    isDirectPg
      ? `SELECT file_name, mime_type, pdf_data
         FROM site_assessment.site_visit_reports
         WHERE visit_id = $1 AND kind = $2`
      : `SELECT file_name, mime_type, encode(pdf_data, 'base64') AS b64
         FROM site_assessment.site_visit_reports
         WHERE visit_id = $1 AND kind = $2`,
    [visitId, kind]
  );

  if (!result.rows.length) {
    return res.status(404).json({ error: 'PDF report not found' });
  }

  const row = result.rows[0];
  const buf = isDirectPg ? row.pdf_data : (row.b64 ? Buffer.from(row.b64, 'base64') : null);
  if (!buf || !buf.length) {
    return res.status(404).json({ error: 'PDF report not found' });
  }

  const safeName = String(row.file_name || `${kind}_report.pdf`).replace(/["\\\r\n]/g, '_');
  res.setHeader('Content-Type', row.mime_type || 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.send(buf);
}));

/* ---------- Frontend Routes ---------- */
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.json({
    name: 'Eternalgy SiteFlow',
    short_name: 'SiteFlow',
    start_url: '/',
    display: 'standalone',
    background_color: '#f3f6f5',
    theme_color: '#0B1F1A',
  });
});

app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'index.html'));
});

/* ---------- Error Handler ---------- */
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

/* ---------- Startup ---------- */
let server = null;

async function start() {
  await ensureSchema();
  startMirror();
  server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Eternalgy SiteFlow running on http://localhost:${PORT} (DB mode: ${getDbMode()})`);
  });
}

async function shutdown() {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await stopMirror();
  await closeDb();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
