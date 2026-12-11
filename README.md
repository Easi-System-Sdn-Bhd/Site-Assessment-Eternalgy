# Site-Assessment-Eternalgy

The Site Assessment Dashboard (`Eternalgy SiteFlow`) enables agents to record and monitor roof conditions, electrical details, site photos, and PDF reports to assess site suitability and support solar installation planning.

## Database Schema

Data is stored in PostgreSQL under the dedicated `site_assessment` schema:
- `site_assessment.site_visits` — survey records, structured summary fields, risk level, timestamps, and full `form_data` JSONB.
- `site_assessment.site_visit_photos` — compressed JPEG photos and annotated (`marked`) image binaries (`BYTEA`) linked to `site_visits` with `ON DELETE CASCADE`.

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
