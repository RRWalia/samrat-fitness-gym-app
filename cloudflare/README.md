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
npx wrangler secret put MEMBER_PORTAL_SECRET
```

> Add your deployed `https://...` origin (custom domain or `*.workers.dev`) to **Authorized JavaScript origins** in Google Cloud Console for `GOOGLE_CLIENT_ID`.

### Member portal (magic link)

Members get a personal link (`/member?token=SFKMP_...`, HMAC-signed with
`MEMBER_PORTAL_SECRET`, 30-day validity) that staff generate from the Member 360°
drawer — "Create portal link" → "Send on WhatsApp" (opens `wa.me` pre-filled).
The portal shows plan + expiry, receipts, streak, gym timings, and lets the
member request a freeze (1–90 days). Requests land in `MemberPortalRequests`;
staff approve/reject in the same drawer — approving pauses the membership from
today and the expiry extends automatically on resume (same logic as staff pause).
Renewals remain front-desk for now (no online gateway).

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

## Parity Notes (Full API Parity)
Implemented on `cloudflare-workers-d1`:
- Auth (`config`, `google`, `me`, `profile/phone`, `logout`, `logout-all`) with Web Crypto JWT + D1 `AuthSessions`
- Public HMAC-signed rotating QR check-in (`POST /api/public/member-checkin`)
- Attendance (`qr-session`, `check-in`, `history`) & rule-aware streaks (`Visit`/`Weekly`/`Calendar`)
- Red-list / No-Show scan (excluding expired memberships) & follow-ups
- Members (`list`, `detail`, `profile` 360° with role redaction/heatmap/churn score, `create` with explicit `consent`, `pause/resume` with `freeze_dates` + expiry extension)
- CSV bulk import (`sample`, `preview`, `import`) with `consent` default `0`, no overlapping active memberships, and payment ledger updates
- Renewals (`expiring`, `scan`, `process` guarded by `PAYMENT_MODE=demo`), Add-on receipts (`Payments.order_id` linked)
- Add-ons (`list`, `purchase` guarded by `PAYMENT_MODE=demo`, `log-usage`, `active-orders`)
- Dashboard (`stats`, `settings` GET/PUT, `audit-logs`), Plans, and Users (`list`, `create`, `patch` with session revocation on scope change)
- Member portal (magic-link): `GET /api/member-portal/:token`, `POST /api/member-portal/:token/freeze-request` (public, token = credential); staff: `GET /api/members/:id/portal-link`, `GET /api/members/:id/portal-requests`, `POST /api/portal/freeze-requests/:id/review`
