# Cloudflare Workers (Hono) + D1 + Static Assets Deployment

This branch (`cloudflare-workers-d1`) ports the Samrat Fitness King backend to **Cloudflare Workers** using **Hono** and **D1** (serverless SQLite), while serving the built React/Vite SPA (`frontend/web/dist`) from the **same origin** via Workers Static Assets.

Benefits over Render Free:
- **Zero cold starts** (no `SERVICE WAKING UP` screen).
- **Edge delivery in India** for instant QR check-in page load.
- **Managed durable SQLite (D1)** with no persistent disk to configure.
- **Free tier** comfortably covers a single-location gym.

---

## 1. Install Dependencies & Build Frontend

```bash
# Build the React/Vite frontend bundle
npm ci --include=dev --ignore-scripts --prefix frontend/web
npm run build --prefix frontend/web

# Install Worker dependencies (Hono + Wrangler)
cd cloudflare && npm install
```

## 2. Create the D1 Database & Apply Schema

```bash
npx wrangler login
npx wrangler d1 create samrat-fitness-db
```

Copy the returned `database_id` into `cloudflare/wrangler.toml` under `[[d1_databases]]`, then apply migrations:

```bash
npm run d1:migrate:remote
```

## 3. Configure Secrets

```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put QR_TOKEN_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put INITIAL_OWNER_EMAIL
```

> Add your deployed `https://...` origin (custom domain or `*.workers.dev`) to **Authorized JavaScript origins** in Google Cloud Console for `GOOGLE_CLIENT_ID`.

## 4. Deploy

```bash
npm run deploy
```

Cron triggers run automatically in UTC:
- `30 0 * * *` (06:00 IST) — Daily No-Show Scan
- `30 1 * * *` (07:00 IST) — Renewal Reminder Scan

## 5. Run Local Tests

```bash
npm test
```

## Parity Notes (Before Cutting Over `main`)
Implemented in this initial port:
- Auth (`config`, `google`, `me`, `logout`, `logout-all`) with Web Crypto JWT + D1 `AuthSessions`
- Public HMAC-signed rotating QR check-in (`POST /api/public/member-checkin`)
- Attendance (`qr-session`, `check-in`, `history`), rule-aware streaks (`Visit`/`Weekly`/`Calendar`)
- Red-list / No-Show scan (excluding expired memberships) & follow-ups
- Members (`list`, `detail`, `create` with explicit `consent`, `pause/resume` with `freeze_dates` + expiry extension)
- Renewals (`expiring`, `scan`, `process` guarded by `PAYMENT_MODE=demo`), Add-on receipts (`Payments.order_id` linked)
- Add-ons (`list`, `purchase` guarded by `PAYMENT_MODE=demo`, `active-orders`)
- Dashboard (`stats`, `settings`, `audit-logs`), Plans, and Users (`list`, `create`)

Still to port before replacing `main` if you actively use them:
- Full CSV bulk import preview/commit (`/api/members/import*`)
- Rich Member 360° profile (`/api/members/:id/profile`)
- Add-on PT usage logging (`POST /api/addons/log-usage`) & user update (`PATCH /api/users/:id`)
- Settings update (`PUT /api/dashboard/settings`) & profile phone update (`PATCH /api/auth/profile/phone`)
