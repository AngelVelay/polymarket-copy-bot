import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';

// ─── Singleton state ────────────────────────────────────────────────────────

let instance: Database.Database | null = null;

// ─── Migration helpers ──────────────────────────────────────────────────────

/**
 * Returns the numeric version prefix from a migration filename.
 * e.g. "001_initial_schema.sql" → 1
 */
function migrationVersion(filename: string): number {
  const match = /^(\d+)/.exec(filename);
  if (!match) throw new Error(`Migration file has no numeric prefix: ${filename}`);
  return parseInt(match[1], 10);
}

/**
 * Reads all *.sql files from the migrations directory, sorted numerically,
 * and applies any whose version is not yet recorded in schema_version.
 */
function runMigrations(db: Database.Database): void {
  // Resolve migrations directory relative to this file's location at runtime.
  // __dirname will be either src/persistence (ts-node) or dist/persistence (compiled).
  // Walk up two levels to reach the project root, then into migrations/.
  const migrationsDir = path.resolve(__dirname, '..', '..', 'migrations');

  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort(); // lexicographic sort preserves numeric-prefix ordering

  // Ensure schema_version table exists before we query it.
  // This is safe to run even before the migration that creates it,
  // because the migration itself has CREATE TABLE IF NOT EXISTS.
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedVersions = new Set<number>(
    (
      db.prepare('SELECT version FROM schema_version').all() as Array<{
        version: number;
      }>
    ).map((r) => r.version),
  );

  for (const file of files) {
    const version = migrationVersion(file);
    if (appliedVersions.has(version)) continue;

    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');

    // Run each migration inside a transaction so it's all-or-nothing.
    db.transaction(() => {
      db.exec(sql);
    })();
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Opens (or creates) the SQLite database, enables WAL mode, runs pending
 * migrations, and returns the connection.  Calling this a second time returns
 * the existing singleton without reopening or re-migrating.
 */
export function initDatabase(dbPath?: string): Database.Database {
  if (instance) return instance;

  const resolvedPath =
    dbPath ?? process.env['SQLITE_DB_PATH'] ?? './data/bot.db';

  // Ensure the parent directory exists.
  const dir = path.dirname(path.resolve(resolvedPath));
  fs.mkdirSync(dir, { recursive: true });

  const db = new Database(resolvedPath);

  // WAL mode gives much better read/write concurrency and is crash-safe.
  db.pragma('journal_mode = WAL');
  // Enforce foreign-key constraints (SQLite disables them by default).
  db.pragma('foreign_keys = ON');

  runMigrations(db);

  instance = db;
  return db;
}

/**
 * Returns the singleton database instance.
 * Throws if `initDatabase` has not been called yet.
 */
export function getDb(): Database.Database {
  if (!instance) {
    throw new Error(
      'Database not initialized. Call initDatabase() before getDb().',
    );
  }
  return instance;
}

/**
 * Closes the database connection and clears the singleton.
 * Safe to call even if the database was never opened.
 */
export function closeDb(): void {
  if (instance) {
    instance.close();
    instance = null;
  }
}
