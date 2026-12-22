CREATE SCHEMA IF NOT EXISTS site_assessment;

CREATE TABLE IF NOT EXISTS site_assessment.site_visits (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'complete')),
  app_version TEXT NOT NULL DEFAULT 'V8.9',
  customer_name TEXT,
  phone TEXT,
  salesperson TEXT,
  visit_date DATE,
  address TEXT,
  property_type TEXT,
  tnb_bill NUMERIC(12,2),
  tnb_account TEXT,
  roof_type TEXT,
  roof_age TEXT,
  roof_leak TEXT,
  roof_repaired TEXT,
  roof_replaced TEXT,
  obstruction TEXT,
  skylift_parking TEXT,
  overhead_cable TEXT,
  phase TEXT,
  upstairs_db TEXT,
  system_type TEXT,
  inverter_location TEXT,
  cable_routing TEXT,
  risk_level TEXT CHECK (risk_level IS NULL OR risk_level IN ('GREEN', 'YELLOW', 'RED')),
  visit_start_time TIMESTAMPTZ,
  visit_completed_time TIMESTAMPTZ,
  uploaded_at TIMESTAMPTZ,
  form_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_visits_updated_at ON site_assessment.site_visits (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_site_visits_status ON site_assessment.site_visits (status);
CREATE INDEX IF NOT EXISTS idx_site_visits_salesperson ON site_assessment.site_visits (salesperson);
CREATE INDEX IF NOT EXISTS idx_site_visits_visit_date ON site_assessment.site_visits (visit_date DESC);
CREATE INDEX IF NOT EXISTS idx_site_visits_customer_name ON site_assessment.site_visits (customer_name);

CREATE TABLE IF NOT EXISTS site_assessment.site_visit_photos (
  id TEXT PRIMARY KEY,
  visit_id TEXT NOT NULL REFERENCES site_assessment.site_visits(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  image_data BYTEA NOT NULL,
  marked_mime_type TEXT,
  marked_size_bytes INTEGER,
  marked_image_data BYTEA,
  quality JSONB,
  taken_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_visit_photos_visit_id ON site_assessment.site_visit_photos (visit_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_site_visit_photos_visit_category ON site_assessment.site_visit_photos (visit_id, category);

CREATE TABLE IF NOT EXISTS site_assessment.site_visit_reports (
  id TEXT PRIMARY KEY,
  visit_id TEXT NOT NULL REFERENCES site_assessment.site_visits(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('internal', 'customer')),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/pdf',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  pdf_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (visit_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_site_visit_reports_visit_id ON site_assessment.site_visit_reports (visit_id);

-- Photos and PDFs are kept in file storage; only the object key is stored here.
-- The BYTEA columns hold files from older versions until `npm run storage:migrate` moves them.
ALTER TABLE site_assessment.site_visit_photos ADD COLUMN IF NOT EXISTS storage_key TEXT;
ALTER TABLE site_assessment.site_visit_photos ADD COLUMN IF NOT EXISTS marked_storage_key TEXT;
ALTER TABLE site_assessment.site_visit_photos ALTER COLUMN image_data DROP NOT NULL;
ALTER TABLE site_assessment.site_visit_reports ADD COLUMN IF NOT EXISTS storage_key TEXT;
ALTER TABLE site_assessment.site_visit_reports ALTER COLUMN pdf_data DROP NOT NULL;

-- The invoice (public.invoice.bubble_id in the main database) a visit belongs to.
ALTER TABLE site_assessment.site_visits ADD COLUMN IF NOT EXISTS invoice_uid TEXT;
CREATE INDEX IF NOT EXISTS idx_site_visits_invoice_uid ON site_assessment.site_visits (invoice_uid);
