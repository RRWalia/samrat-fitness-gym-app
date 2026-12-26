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
- Dashboard (`stats`, `daily-summary`, `settings` GET/PUT, `audit-logs`), Plans, and Users (`list`, `create`, `patch` with session revocation on scope change)
- Member portal (magic-link): `GET /api/member-portal/:token`, `POST /api/member-portal/:token/freeze-request` (public, token = credential); staff: `GET /api/members/:id/portal-link`, `GET /api/members/:id/portal-requests`, `POST /api/portal/freeze-requests/:id/review`

### Response-shape parity with the Express controllers
The Worker handlers now return the same JSON shapes as `backend/src/controllers/*` so the
React frontend (built against the Express API) renders identically:
- `GET /api/dashboard/stats` → `{ success, summary: { activeMembersCount, totalMembersCount, todayCheckinsCount, sevenDayActiveCount, attendanceActivityRate, openNoShowCasesCount, returnedCasesCount, recoveryRate, renewalsDue7dCount, renewalRevenueThisMonth, onTimeRenewalRate, addonRevenueThisMonth, addonConversionRate, dataAlerts: [{severity,message}], attendanceTrend: [{check_date,count}] } }`
- `GET /api/dashboard/daily-summary` → `{ success, date, gymName, todayCheckins, newNoShow, followUpsDone, renewalsCollected, addonSold, tomorrowPtCount }` (new route)
- `GET /api/red-list` → `{ success, count, data: [{ case_id, member_id, threshold_date, risk_days, case_status, next_action_date, created_at, updated_at, member_name, member_phone, member_email, risk_state, member_status, plan_name, membership_expiry, last_attendance_time, followUps: [latest first] }] }`; `POST /api/red-list/follow-up` → `{ success, message, followUpId, newStatus }` with Express status rules (`Cancelled` → Closed, next_action_date → Follow-up due)
- `GET /api/renewals/expiring` → rows with `membership_id, member_id, start_date, expiry_date, membership_status, member_name, member_phone, member_email, risk_state, plan_id, plan_name, duration_months, base_price, discount, days_to_expiry, last_check_in` and Express timeframe filters
- `GET /api/renewals/offers/:memberId` → `{ success, member: {id,name,phone}, currentMembership, offers: [{planId,name,durationMonths,basePrice,standardDiscount,loyaltyBonus,finalPayable,benefits}] }` (new route; ₹200 loyalty bonus)
- `POST /api/renewals/process` (demo mode) → `{ success, simulated, message, data: { paymentId, memberId, amount, providerReference, status, fulfillment } }`. The previous Active membership(s) are expired in the same D1 batch that creates the new one. Express actually leaves the old row `Active` and stacks the new start date at the old expiry; the Worker keeps the stacking but also marks the old row `Expired` (the same rule Express's CSV import applies) so a member never carries two Active memberships.
- `GET /api/members` / `GET /api/members/:id` → Express row fields (`plan_name`, `membership_status`, `current_streak`, `best_streak`, `streak_target`, `last_attendance`, `past_7d_checkins`), `accessScope` key, and role-scoped column redaction
- `GET /api/members/:id/profile` → exact nested Member 360° shape (`member`, `trainer`, `membership` with `daysLeft`/`daysToExpiryLabel`, `memberships`, `streak`, `attendance` with 112-day `heatmap` incl. `dayOfWeek`, `payments` with merged `timeline`, `noShow` with `openCase`/`allCases`/`followUps` incl. `staff_name`, `churnRisk` with lowercase `level` and `{points,label,severity}` factors) and Express role redaction (full / `assigned_pt_client` / `assisted_lookup`)
- CSV import preview/import → Express shapes: `summary` with `importable`, summarized `rows`, summarized `issues` (arrays), `duplicateMode` (`update` | `skip-existing`), `detectedColumns`, `availablePlans`, `truncated`/`ignoredRows`/`maxRows`; import returns 201 with `imported` and 422 when nothing is importable
- Check-in (`public` and staff) → `{ success, message: "Welcome to Samrat Fitness King, <name>! 🎉", attendanceId, checkInTime, member: {id,name,phone,status}, streak: {current,best,target}, noShowCaseResolved }`
- `GET /api/attendance/history` → Express columns (`member_id`, `member_name`, `member_phone`, `risk_state`, `current_streak`, `correction_reason`), `member_id` filter, limit clamp 1–100
- `GET /api/dashboard/audit-logs` → `{ success, count, data }` limited to 50, newest first

### Remaining (honest) differences
- `renewals/process` requires `PAYMENT_MODE=demo`; the deployed worker runs `PAYMENT_MODE=live`, so renewals stay front-desk until a gateway is wired (same guard as Express in production).
- CSV import row limit is 500 (Express allows 2000) — Workers subrequest limits; reported honestly as `maxRows`.
- Dashboard "this month" revenue uses the Asia/Kolkata month prefix of `created_at` via `substr(...,1,7)`; Express uses SQLite `strftime` against the server-local clock. `created_at` is written in UTC by D1 defaults, so rows created between 00:00 and 05:30 IST count toward the previous IST month (identical skew exists in Express, whose `created_at` is also UTC).
- `GET /api/members/:id` trainer access checks PT add-on assignments (COALESCE of `trainer_product_id`/`trainer_id`), exactly like Express; the member-portal routes are Worker-only (no Express equivalent).
