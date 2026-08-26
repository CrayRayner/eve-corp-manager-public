'use strict';
/**
 * Shared database backup / restore logic.
 *
 * Used by BOTH:
 *   • routes/settings.js — the normal, logged-in Backup & Restore card
 *   • routes/auth.js     — the login-screen recovery panel, which must work
 *                          WITHOUT a session (a corrupt DB breaks login itself,
 *                          so gating recovery behind login is a dead end)
 *
 * Keep the logic here only — two copies would drift, and a restore path that
 * silently behaves differently depending on where it was triggered is exactly
 * the kind of bug you never notice until you need it.
 */
const fs     = require('fs');
const path   = require('path');
const multer = require('multer');
const { db, DB_PATH, integrityVerdict } = require('./db');

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');

// Uploaded restore files land here first, then get staged next to the DB.
const uploadDir = path.join(path.dirname(DB_PATH), 'upload');
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => { fs.mkdirSync(uploadDir, { recursive: true }); cb(null, uploadDir); },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
});

/** Current database health, as determined once at startup by db.js. */
function getStatus() {
  return {
    healthy: integrityVerdict === 'ok',
    verdict: integrityVerdict,
    dbPath:  DB_PATH,
    exists:  fs.existsSync(DB_PATH),
  };
}

// Tables whose contents tell you at a glance whether a backup is worth restoring.
// alt_mappings / metenox_manual_materials / structure_gas are hand-entered work that
// cannot be re-fetched from ESI — those are the ones you must not lose.
const CONTENT_STATS = [
  ['altMappings',  'SELECT COUNT(*) AS n FROM alt_mappings'],
  ['metenoxMats',  'SELECT COUNT(*) AS n FROM metenox_manual_materials'],
  ['gasEntries',   'SELECT COUNT(*) AS n FROM structure_gas WHERE quantity_refilled > 0'],
  ['walletRows',   'SELECT COUNT(*) AS n FROM wallet_journal'],
  ['contracts',    'SELECT COUNT(*) AS n FROM corp_contracts'],
  ['settings',     'SELECT COUNT(*) AS n FROM notification_settings'],
];

// Only files the app itself creates are offered for restore.
// The timestamp part is digits/dashes ONLY: `[\w-]+` also matched the "-shm" of a
// backup's SQLite side file, so every corp.db.unsynced-<ts>-shm was listed as a
// broken backup ("Not a SQLite database") — which it is, because it is not a backup.
const BACKUP_PATTERN = /^corp\.db(\.bak|\.corrupt-backup|\.pre-download\.bak|\.pre-blobfix-[\d-]+\.bak|\.before-rebuild-[\d-]+\.bak|\.unsynced-[\d-]+)$/;

// Belt and braces: -wal/-shm belong TO a database, they are never one themselves.
const SQLITE_SIDE_FILE = /-(wal|shm)$/;

/**
 * List restorable backup files next to the database, WITH their contents.
 *
 * The whole point: a file called "corp.db.pre-download.bak" tells you nothing about
 * whether it still holds your 148 alt mappings. Opening each candidate read-only and
 * counting the rows that matter turns "which of these do I restore?" from guesswork
 * into a decision you can actually make.
 */
function listBackups() {
  const Database = require('better-sqlite3');
  const dir = path.dirname(DB_PATH);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }

  const out = [];
  for (const name of names) {
    if (SQLITE_SIDE_FILE.test(name)) continue;
    if (!BACKUP_PATTERN.test(name)) continue;
    const full = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size < 512) continue;

    const entry = {
      name,
      sizeBytes: stat.size,
      modified:  stat.mtime.toISOString(),
      healthy:   false,
      stats:     {},
      error:     null,
    };

    let probe;
    try {
      if (!isSqliteFile(full)) throw new Error('Not a SQLite database');
      probe = new Database(full, { readonly: true, fileMustExist: true });
      entry.healthy = probe.pragma('quick_check', { simple: true }) === 'ok';
      for (const [key, sql] of CONTENT_STATS) {
        try { entry.stats[key] = probe.prepare(sql).get().n; }
        catch { entry.stats[key] = null; }   // table missing in an older backup
      }
    } catch (e) {
      entry.error = e.message;
    } finally {
      try { probe?.close(); } catch {}
    }
    out.push(entry);
  }
  // Newest first — usually, though not always, the one you want
  out.sort((a, b) => b.modified.localeCompare(a.modified));
  return out;
}

/**
 * Stage one of the listed backups for restore on next launch.
 * The name is matched against the actual directory listing rather than joined
 * blindly, so no caller can walk out of the database folder with a crafted name.
 */
function stageRestoreFromBackup(name) {
  const match = listBackups().find(b => b.name === name);
  if (!match) throw new Error('Unknown backup file');
  if (match.error) throw new Error(`That file is not usable: ${match.error}`);

  const full = path.join(path.dirname(DB_PATH), match.name);
  fs.copyFileSync(full, DB_PATH + '.restore');
  return {
    ok: true,
    restored: match.name,
    message: `"${match.name}" staged. Restart the application to complete the restore.`,
  };
}

/**
 * Write a consistent snapshot of the live DB to `${DB_PATH}.backup-tmp`.
 * Uses SQLite's online backup API — safe with WAL, unlike copying the raw file.
 * Caller is responsible for deleting the file when done streaming it.
 */
async function createSnapshot() {
  if (!fs.existsSync(DB_PATH)) throw new Error('Database not found');
  const tmpPath = DB_PATH + '.backup-tmp';
  await db.backup(tmpPath);
  return tmpPath;
}

/** True if the file starts with the SQLite magic header. */
function isSqliteFile(filePath) {
  // NOTE: fs.readFileSync ignores {start,end} — must use a file descriptor.
  const fd  = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(SQLITE_MAGIC.length);
  try {
    fs.readSync(fd, buf, 0, SQLITE_MAGIC.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return buf.equals(SQLITE_MAGIC);
}

/**
 * Validate an uploaded file and stage it as `${DB_PATH}.restore`.
 * Electron's main.js swaps it in on the next launch, before the DB is opened —
 * replacing a database that is currently open would corrupt it.
 * Always consumes (deletes) the uploaded temp file.
 * Throws on invalid input; the message is safe to show the user.
 */
function stageRestore(uploadedPath) {
  try {
    if (!isSqliteFile(uploadedPath)) {
      throw new Error('Uploaded file is not a valid SQLite database');
    }
    fs.copyFileSync(uploadedPath, DB_PATH + '.restore');
  } finally {
    try { fs.unlinkSync(uploadedPath); } catch {}
  }
  return { ok: true, message: 'Backup staged. Restart the application to complete the restore.' };
}

/**
 * Reject requests that did not originate from the app's own page.
 * The logged-in routes are CSRF-safe via the sameSite:'strict' session cookie;
 * the unauthenticated recovery routes have no cookie to rely on, so a malicious
 * page could otherwise POST a database at localhost while the app is running.
 */
function sameOriginOnly(req, res, next) {
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') {
    return res.status(403).json({ error: 'Cross-origin request refused' });
  }
  const origin = req.get('origin');
  if (origin) {
    let ok = false;
    try {
      const host = new URL(origin).hostname;
      ok = host === 'localhost' || host === '127.0.0.1';
    } catch { ok = false; }
    if (!ok) return res.status(403).json({ error: 'Cross-origin request refused' });
  }
  next();
}

module.exports = {
  upload, getStatus, createSnapshot, stageRestore, isSqliteFile, sameOriginOnly, DB_PATH,
  listBackups, stageRestoreFromBackup,
};
