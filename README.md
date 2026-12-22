# Site-Assessment-Eternalgy

The Site Assessment Dashboard (`Eternalgy SiteFlow`) enables agents to record and monitor roof conditions, electrical details, site photos, and PDF reports to assess site suitability and support solar installation planning.

## Database Schema

Data is stored in PostgreSQL under the dedicated `site_assessment` schema:
- `site_assessment.site_visits` — survey records, structured summary fields, risk level, timestamps, and full `form_data` JSONB.
- `site_assessment.site_visit_photos` — storage keys and details of photos and annotated (`marked`) images, linked to `site_visits` with `ON DELETE CASCADE`.
- `site_assessment.site_visit_reports` — storage keys and details of generated PDF reports.

## File Storage

Photos and PDFs are stored in `eter-drive-api` (S3-compatible, bucket `video`) under `site-assessment/YYYY/MM/DD/<uuid>-<filename>`. PostgreSQL keeps only the key. The browser never talks to the storage directly; the server uploads and downloads.

1. Set `ETER_DRIVE_S3_ACCESS_KEY_ID` and `ETER_DRIVE_S3_SECRET_ACCESS_KEY`. Without them, photo and PDF uploads fail.
2. Run `npm run storage:check` to test the real storage (upload, download, SHA-256 compare, delete).
3. Run `npm run storage:migrate` once to move files that older versions saved inside PostgreSQL. Until then they still open normally.

Deleting or replacing a photo or PDF also deletes its old file from storage.

## Second Database (`MAIN_DATABASE_URL`)

When `MAIN_DATABASE_URL` is set, every visit, photo and PDF record is also copied to that database (storage keys, not the files), in the same `site_assessment` schema (created automatically).

- `DATABASE_URL` stays the source of truth; the app only shows data from it.
- Copying runs in the background. If the main database is down, saving still works and missed records are copied once it is back.
- On startup and every 5 minutes the two are compared, so records saved before `MAIN_DATABASE_URL` was set are copied too.
- Deleting a visit deletes it from both. If the main database is down, the delete is refused.
- `GET /api/health` reports sync state under `mainDb` (`ok`, `pending`, `lastSyncedAt`).

## Local Development

1. Copy `.env.example` to `.env` and set either `DATABASE_URL` or `PG_PROXY_URL` + `PG_PROXY_DB` + `PG_PROXY_TOKEN`.
2. Install dependencies and initialize the schema:
   ```bash
   npm install
   npm run db:init
   ```
3. Start the server:
   ```bash
   npm start
   ```
   Open `http://localhost:3000`.

## Railway Deployment (Same Cluster)

1. Deploy this repository as a Railway service in the same project/cluster as PostgreSQL (`NUrul_DB`).
2. Set `DATABASE_URL` (for example `${{Postgres.DATABASE_URL}}` or `DATABASE_PRIVATE_URL`) in the service Variables.
3. Railway uses `railway.json` (`npm start`, healthcheck `/api/health`). On startup, `server.js` ensures the `site_assessment` schema and tables exist automatically and connects directly over `pg`.
