#!/usr/bin/env node
// Creates a consistent, integrity-checked SQLite snapshot using VACUUM INTO
// (safe to run while the server is live in WAL mode) and uploads it to Cloudflare R2.
//
// Usage:
//   npm run backup:r2
//   DRY_RUN=1 npm run backup:r2   # creates and verifies snapshot locally without uploading

const fs = require('fs');
const os = require('os');
const path = require('path');

const backendDir = path.resolve(__dirname, '../backend');
require(path.join(backendDir, 'node_modules/dotenv')).config({ path: path.join(backendDir, '.env'), quiet: true });
const Database = require(path.join(backendDir, 'node_modules/better-sqlite3'));
const { getR2Config, putObject } = require(path.join(backendDir, 'src/services/r2Storage.service'));

async function main() {
  const configuredPath = process.env.DB_PATH;
  const dbPath = configuredPath
    ? path.resolve(backendDir, configuredPath)
    : path.resolve(backendDir, 'gym.db');

  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database file not found at ${dbPath}`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samrat-r2-backup-'));
  const snapshotPath = path.join(tmpDir, `gym-${stamp}.db`);

  let sourceDb;
  let verifyDb;
  try {
    sourceDb = new Database(dbPath, { readonly: true, fileMustExist: true });
    sourceDb.pragma('busy_timeout = 5000');
    const escapedPath = snapshotPath.replace(/'/g, "''");
    sourceDb.exec(`VACUUM INTO '${escapedPath}'`);
    sourceDb.close();
    sourceDb = null;

    verifyDb = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    const integrity = verifyDb.pragma('integrity_check', { simple: true });
    verifyDb.close();
    verifyDb = null;

    if (integrity !== 'ok') {
      throw new Error(`Snapshot integrity check failed: ${integrity}`);
    }

    const bytes = fs.readFileSync(snapshotPath);
    console.log(`✅ Created verified SQLite snapshot (${bytes.length} bytes): ${snapshotPath}`);

    if (process.env.DRY_RUN === '1') {
      console.log('DRY_RUN=1 set — skipping upload to Cloudflare R2.');
      return;
    }

    const config = getR2Config();
    if (!config.configured) {
      throw new Error(`Cloudflare R2 env vars missing: ${config.missing.join(', ')}`);
    }

    const timestampedKey = `${config.backupPrefix}/gym-${stamp}.db`;
    const latestKey = `${config.backupPrefix}/latest.db`;

    const uploaded = await putObject(timestampedKey, bytes, 'application/x-sqlite3', config);
    await putObject(latestKey, bytes, 'application/x-sqlite3', config);

    console.log(`✅ Uploaded backup to R2 bucket "${config.bucket}":`);
    console.log(`   - ${uploaded.key} (${uploaded.bytes} bytes, sha256: ${uploaded.sha256})`);
    console.log(`   - ${latestKey}`);
  } finally {
    if (sourceDb) sourceDb.close();
    if (verifyDb) verifyDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ R2 backup failed:', err.message);
  process.exit(1);
});
