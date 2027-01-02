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

### Member app (installable PWA at `/member-checkin`)
The member-facing app is a standalone PWA — installable from the browser menu
("Add to Home Screen"; Chrome/Android gets the install prompt, iOS via Share →
Add to Home Screen). It opens standalone with its own icon
(`public/icon-192.png` / `icon-512.png`), portrait layout, and a service worker
(`public/sw.js`) that caches the app shell (hashed Vite bundles cache-first,
navigations network-first with offline fallback) while **never** caching `/api/*`.
The app remembers the member's name/number on the device (localStorage only)
for a prefilled return visit. Check-in still requires the **current** kiosk QR:
members tap "Scan Gate QR" and use the in-app camera (`jsqr` + `getUserMedia`,
rear camera) to scan the front-desk code — no separate camera app needed; the
QR from the phone-camera app still works identically. Unknown numbers flow
into self-registration; registered numbers check in (or get the renewal prompt
when expired).

### Walk-ins: free trials + paid day passes
Borrowed from Fitness360's `FreeTrialVisit` (idea, not code). The Front-Desk
Kiosk has a "Walk-in Visitor" card: **Free Trial** (₹0, max 2 per phone
lifetime — the 3rd attempt gets a 409 suggesting a day pass) and **Paid Day
Pass** (flexible ₹ amount collected at the counter). Phone matching is
digit-suffix tolerant (stored `+9198…` vs typed `98…` hit the same counter).
API (staff `attendanceAccess`): `GET /api/walk-ins[?date=YYYY-MM-DD]`,
`POST /api/walk-ins { kind, name, phone, amount?, notes? }` (amount in ₹).
Daily summary + the `/api/hooks/daily-report` automation hook include
`walkInsToday`, `trialsToday`, `dayPassesToday` and `dayPassCollected` (₹).

### Member self-registration (kiosk QR, fresh-start friendly)
A member who scans the kiosk QR and enters an **unknown** mobile number is offered
self-registration (`/member-checkin` → "New Member Registration"): name, mobile,
optional email, plan (from the gym's active plan catalog), WhatsApp consent.
`POST /api/public/member-register` (QR-token gated, rate-limited 10/hour/IP)
creates Member + Streaks + an **Active** membership from today (`Self_Registration`)
plus a **Pending** payment record (no gateway — the front desk collects cash/UPI;
the success screen shows the amount due), then checks the new member in and
returns the check-in shape plus `membership: { planName, startDate, validTill, amountDue }`.
Already-registered numbers get `alreadyRegistered: true` and go to the normal
check-in flow (expired memberships still prompt a front-desk renewal).
`GET /api/public/registration-options?token=` serves the plan list to the form.

**Fresh-start go-live (existing deployment — the DB already has 0001/0002):**

```bash
cd cloudflare

# 1. Apply pending migrations (0003_audit_fixes.sql: RateLimitCounters table,
#    money -> integral paise, UTC timestamps -> IST, unique provider_reference,
#    missing indexes). Tracked in D1's migration ledger — safe to re-run.
npx wrangler d1 migrations apply DB --remote

# 2. Plan catalog — edit seed/plans.example.sql prices FIRST (paise, ₹1 = 100).
#    No-op when plans already exist.
npx wrangler d1 execute DB --remote --file seed/plans.example.sql

# 3. Build the SPA (kiosk registration form) and deploy Worker + assets.
npm run build --prefix ../frontend/web
npm run deploy

# 4. Verify: counts + a real scan of the kiosk QR with an unregistered number.
npx wrangler d1 execute DB --remote --command "SELECT (SELECT COUNT(*) FROM Plans) AS plans, (SELECT COUNT(*) FROM Members) AS members;"
```

> ⚠️ Never apply the migration by hand with
> `wrangler d1 execute DB --remote --file migrations/0003_audit_fixes.sql` —
> it is NOT idempotent (a second run would multiply money ×100 again and shift
> timestamps another +5:30). Always use `d1 migrations apply`, which applies
> each migration exactly once. Apply migrations **before** deploying: the new
> code expects paise amounts, IST timestamps, and the `RateLimitCounters`
> table — check-in and self-registration would error without them.

The migration-first order briefly shows amounts in paise on the OLD deployed
frontend (a few minutes between steps 1 and 3); the new bundle fixes it.

### Free automation stack (no n8n, no paid services)
n8n Cloud is paid and self-hosting needs an always-on server, so the automation
runs on what is already free — Worker cron triggers, D1, the owner's Google
account (Sheets + Apps Script + Gmail), and WhatsApp click-to-chat:

- **`GET /api/hooks/new-members?since=`** — members registered after `since`
  (ISO datetime/YYYY-MM-DD; default last 24h) with plan + membership fields,
  for the Google Sheets mirror.
- **`GET /api/hooks/expiring?days=3`** — Active memberships expiring within N
  days, each with `days_to_expiry`, renewal ₹, a pre-written reminder message
  and a ready `wa_me_link`.
- **`GET /api/hooks/daily-report`** — the daily closing numbers (check-ins,
  new members, collections, follow-ups) + expiring-this-week + pending
  (self-registration) payments.

All three are protected by the `AUTOMATION_HOOK_SECRET` secret (header
`X-Hook-Secret` or `?secret=`, constant-time compared) and return 401 until
`npx wrangler secret put AUTOMATION_HOOK_SECRET` is set.

**Setup (Google side, ~3 minutes, free):** create a Google Sheet → Extensions →
Apps Script → paste `cloudflare/automation/apps-script-sheet-sync.js` → fill in
`WORKER_URL`, `HOOK_SECRET`, `OWNER_EMAIL` at the top → approve OAuth once →
add two time-driven triggers (sync every 15 min; daily report 7–8 am). New
members auto-append to the "Members" tab; the daily report emails from your
own Gmail (MailApp free quota ~100/day) and files into a "Daily Reports" tab.

**WhatsApp reminders:** business-initiated template messages are a paid Meta
product, so delivery is one-tap — the Renewal Engine tab has a "Remind" button
per row that opens `wa.me` with the pre-filled reminder from the owner's own
WhatsApp (free, unlimited). The renewal scan still queues reminder records for
the audit trail.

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
- The member-portal (magic-link) routes are Worker-only — no Express equivalent.

### Audit fixes (migration `0003_audit_fixes.sql`)
- **Money in integral paise.** All money columns (Plans, AddOns, Payments, RenewalOrders, AddOnOrders) hold integers in paise — exact integer arithmetic end to end. The API still returns integral **rupees** (Express shape: the React components render `₹${amount}` directly). The columns keep their REAL column affinity: rebuilding those tables under D1's enforced foreign keys is too risky for a live DB, but every stored value is an integer (exact in IEEE-754) and no fractional arithmetic remains. Migration backfills existing rows ×100.
- **Gym-local timestamps.** Express wrote business timestamps with `datetime('now','localtime')`; D1 defaults wrote UTC, which skewed "today"/"this month" revenue boundaries. The Worker now writes `created_at` explicitly (Asia/Kolkata) on every Payments/RenewalOrders/AddOnOrders/NoShowCases/Notifications/Members insert, and migration `0003` shifts UTC-era rows +5:30 (CSV-import Payments, written in IST already, are excluded by their `IMP%` provider reference).
- **`UNIQUE` on `Payments.provider_reference`** (partial index, `WHERE provider_reference IS NOT NULL`) — idempotency is now enforced by the schema, not just the pre-read check.
- **Missing indexes** added: `Payments(member_id)`, `RenewalOrders(membership_id)`, `RenewalOrders(payment_id)`, `Memberships(member_id)`, `Members(status)`, `NoShowCases(member_id)`, `FollowUps(case_id)`, `AddOnOrders(member_id)`, `AddOnOrders(addon_id)`, `Notifications(member_id)`, `AuditLogs(timestamp)`.
- **Rate limiting on public endpoints** (new `RateLimitCounters` table + `src/lib/rateLimit.js`, fixed-window D1 counters):
  - `POST /api/public/member-checkin`: 30 req/hour per IP, then 5 req/hour per phone number; 429 + `Retry-After` with a generic message.
  - `GET /api/member-portal/:token` and `POST /api/member-portal/:token/freeze-request`: 20 req/hour per member id (the token is verified by pure HMAC first, so abuse cannot force DB lookups).
  - Stale windows are cleaned opportunistically (~2% of calls).
- **Public check-in no longer echoes `memberId`/`memberName`** on the expired-membership 400 response — an anonymous caller with a phone number could otherwise confirm a member's identity/status. (`needsRenewal: true` is kept; the frontend reads only `success`/`error`.)
- Member 360° drawer footer scope label fixed (it read `accessScope` from `data` instead of the response root).
