#!/usr/bin/env node
// Downloads a SQLite backup from Cloudflare R2, verifies PRAGMA integrity_check,
// backs up any existing local DB file, and restores the snapshot to DB_PATH.
//
// Usage:
//   npm run restore:r2
//   node scripts/restoreFromR2.js backups/sqlite/gym-2026-12-26T00-00-00-000Z.db

const fs = require('fs');
const os = require('os');
const path = require('path');

const backendDir = path.resolve(__dirname, '../backend');
require(path.join(backendDir, 'node_modules/dotenv')).config({ path: path.join(backendDir, '.env'), quiet: true });
const Database = require(path.join(backendDir, 'node_modules/better-sqlite3'));
const { getR2Config, getObject } = require(path.join(backendDir, 'src/services/r2Storage.service'));

async function main() {
  const config = getR2Config();
  if (!config.configured) {
    throw new Error(`Cloudflare R2 env vars missing: ${config.missing.join(', ')}`);
  }

  const key = process.argv[2] || `${config.backupPrefix}/latest.db`;
  const configuredPath = process.env.DB_PATH;
  const dbPath = configuredPath
    ? path.resolve(backendDir, configuredPath)
    : path.resolve(backendDir, 'gym.db');

  console.log(`Downloading ${key} from R2 bucket "${config.bucket}"...`);
  const data = await getObject(key, config);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samrat-r2-restore-'));
  const candidatePath = path.join(tmpDir, 'restore-candidate.db');

  let checkDb;
  try {
    fs.writeFileSync(candidatePath, data);
    checkDb = new Database(candidatePath, { readonly: true, fileMustExist: true });
    const integrity = checkDb.pragma('integrity_check', { simple: true });
    checkDb.close();
    checkDb = null;

    if (integrity !== 'ok') {
      throw new Error(`Downloaded backup failed integrity check: ${integrity}`);
    }

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    if (fs.existsSync(dbPath)) {
      const safetyBackup = `${dbPath}.pre-restore.${Date.now()}`;
      fs.copyFileSync(dbPath, safetyBackup);
      console.log(`Backed up existing database to ${safetyBackup}`);
    }

    // Remove stale WAL/SHM files before replacing the database file.
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${suffix}`)) {
        fs.rmSync(`${dbPath}${suffix}`, { force: true });
      }
    }

    fs.copyFileSync(candidatePath, dbPath);
    console.log(`✅ Restored verified backup (${data.length} bytes) to ${dbPath}`);
    console.log('Restart the server process so connections open the restored database.');
  } finally {
    if (checkDb) checkDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ R2 restore failed:', err.message);
  process.exit(1);
});
