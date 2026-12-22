// Read-only invoice lookup in the main database (MAIN_DATABASE_URL).
// The invoice UID is public.invoice.bubble_id.
import { getMainPool, query } from './client.js';

export const INVOICE_SQL = `
  SELECT
    i.bubble_id AS uid,
    i.invoice_number,
    i.is_deleted,
    COALESCE(NULLIF(TRIM(c.name), ''), i.customer_name_snapshot) AS customer_name,
    COALESCE(NULLIF(TRIM(c.phone), ''), i.customer_phone_snapshot) AS phone,
    COALESCE(
      NULLIF(TRIM(s.installation_address), ''),
      NULLIF(TRIM(c.address), ''),
      i.customer_address_snapshot
    ) AS address,
    a.name AS agent_name
  FROM public.invoice i
  LEFT JOIN public.customer c ON c.customer_id = i.linked_customer
  LEFT JOIN public.agent a ON a.bubble_id = i.linked_agent
  LEFT JOIN public.seda_registration s ON s.bubble_id = i.linked_seda_registration
  WHERE i.bubble_id = $1
  LIMIT 1
`;

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());

/** The invoice with its customer and sales agent, or null when the UID is unknown. */
export async function lookupInvoice(uid) {
  const result = process.env.MAIN_DATABASE_URL
    ? await getMainPool().query(INVOICE_SQL, [uid])
    : await query(INVOICE_SQL, [uid]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    uid: text(row.uid),
    invoiceNumber: text(row.invoice_number),
    deleted: row.is_deleted === true,
    customerName: text(row.customer_name),
    phone: text(row.phone),
    address: text(row.address),
    agentName: text(row.agent_name),
  };
}

// The way back from an invoice to its report: public.invoice.linked_site_assessment (visit id)
// and site_assessment_report_url (the PDF). Only rows whose link is wrong are written.
const UNLINK_SQL = `
  UPDATE public.invoice i
  SET linked_site_assessment = NULL, site_assessment_report_url = NULL
  WHERE i.linked_site_assessment IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM site_assessment.site_visit_reports r
      WHERE r.visit_id = i.linked_site_assessment AND r.kind = 'internal'
    )
`;

// With several submitted reports for one invoice, the latest one is linked.
const LINK_SQL = `
  UPDATE public.invoice i
  SET linked_site_assessment = s.id,
      site_assessment_report_url = $1::text || '/api/visits/' || s.id || '/reports/internal/pdf'
  FROM (
    SELECT DISTINCT ON (v.invoice_uid) v.invoice_uid, v.id
    FROM site_assessment.site_visits v
    JOIN site_assessment.site_visit_reports r ON r.visit_id = v.id AND r.kind = 'internal'
    WHERE v.invoice_uid IS NOT NULL
    ORDER BY v.invoice_uid, r.updated_at DESC
  ) s
  WHERE i.bubble_id = s.invoice_uid AND i.linked_site_assessment IS DISTINCT FROM s.id
`;

/** Runs on the main database, which holds both the invoices and the copied reports. */
export async function linkReportsToInvoices() {
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN;
  await getMainPool().query(UNLINK_SQL);
  await getMainPool().query(LINK_SQL, [domain ? `https://${domain}` : '']);
}
