# Cloudflare Proxy, Tunnel & R2 Backup Setup

Recommended production architecture for **Samrat Fitness King**:
- **Cloudflare DNS / Proxy / SSL / WAF (or Tunnel)** in front of the existing Express + React full-stack server.
- **Persistent SQLite disk** (`DB_PATH=/var/data/gym.db`) on the host (e.g., Render Starter + Disk or a VPS Docker volume).
- **Cloudflare R2** (S3-compatible object storage, zero egress) for automated off-host SQLite backups and static assets (trainer/add-on images, exported receipts).

---

## 1. Cloudflare DNS / Proxy / SSL / WAF

1. **Add your domain** to Cloudflare and point a **proxied** (orange cloud) record (`CNAME` for Render, or `A`/`AAAA` for a VPS) to your origin server.
2. **SSL/TLS mode**: Set to **Full (strict)**.
3. **Edge Rate Limiting** (Security → WAF → Rate limiting rules):
   - Add a rule on `POST /api/public/member-checkin` (e.g., 20 requests / minute per IP, action: Block or Managed Challenge) to prevent brute-force phone enumeration or spoofed check-in bursts.
4. **Google OAuth Origin**:
   - Add `https://your-domain.com` to **Authorized JavaScript origins** in Google Cloud Console for `GOOGLE_CLIENT_ID`.
5. **No-cache rule for API**:
   - The server already sends `Cache-Control: no-store` on `/api/*`. Optionally add a Cloudflare Cache Rule bypassing cache for URI path starting with `/api/`.

### Optional: Cloudflare Tunnel (for VPS / on-prem gym server)
If running via Docker on a VPS or local machine without exposing ports:
1. Create a tunnel in **Cloudflare Zero Trust → Networks → Tunnels**.
2. Point the tunnel's public hostname (e.g., `app.your-domain.com`) to `http://localhost:5001` (or your container service name).
3. Close inbound ports `80`/`443`/`5001` on the host firewall.

---

## 2. Cloudflare R2 Bucket & API Token

1. In the Cloudflare dashboard, open **R2 Object Storage → Create bucket** (e.g., `samrat-gym-backups`).
2. Under **R2 → Manage R2 API Tokens → Create API token**:
   - Permission: **Object Read & Write**
   - Scope: **Apply to specific buckets only** → select `samrat-gym-backups`
3. Record these values in your host environment (never commit them to Git):
   - `R2_ACCOUNT_ID`
   - `R2_BUCKET_NAME`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BACKUP_PREFIX=backups/sqlite`
   - `R2_PUBLIC_BASE_URL` (optional, only if you also serve public add-on/trainer images via an R2 custom domain)

---

## 3. Automated SQLite Backups & Disaster Recovery

The backup script uses SQLite `VACUUM INTO` (safe while the server is running in WAL mode), checks `PRAGMA integrity_check`, and uploads both a timestamped snapshot and `latest.db` to R2 using zero-dependency AWS Signature V4.

### Test locally (no upload)
```bash
DRY_RUN=1 npm run backup:r2
```

### Run an off-host backup to R2
```bash
npm run backup:r2
```

### Schedule daily backups (cron example — 02:30 IST / 21:00 UTC)
```cron
0 21 * * * cd /app && npm run backup:r2 >> /var/log/samrat-r2-backup.log 2>&1
```

### Restore from R2 (disaster recovery / moving hosts)
1. Stop the server process so no connections hold `gym.db`.
2. Run:
   ```bash
   # Restores backups/sqlite/latest.db by default:
   npm run restore:r2

   # Or restore a specific timestamped snapshot:
   node scripts/restoreFromR2.js backups/sqlite/gym-2026-12-26T00-00-00-000Z.db
   ```
3. The script verifies `PRAGMA integrity_check`, backs up any existing local DB to `*.pre-restore.<timestamp>`, removes stale `-wal`/`-shm` files, and replaces `DB_PATH`.
4. Start the server again.

### Note on Continuous Replication (Litestream)
For near-zero RPO (continuous streaming replication instead of daily/hourly snapshots), you can run [Litestream](https://litestream.io/) as a sidecar pointing at the same R2 bucket using `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` and endpoint `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`.
