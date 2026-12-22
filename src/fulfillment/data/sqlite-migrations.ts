import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findBackendRoot } from './storage-config';

export const SUPPORTED_SCHEMA_VERSION = 1;
export const SQLITE_BUSY_TIMEOUT_MS = 2_000;

type MigrationFile = {
  version: number;
  filename: string;
  sql: string;
};

const migrationFilePattern = /^(\d{4})_[a-z0-9_]+\.sql$/;

export function resolveMigrationsDir(customDir?: string): string {
  if (customDir) return resolve(customDir);
  return join(findBackendRoot(), 'migrations');
}

function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  const entries = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  const seenVersions = new Set<number>();
  const migrations: MigrationFile[] = [];

  for (const filename of entries) {
    const match = migrationFilePattern.exec(filename);
    if (!match) {
      throw new Error(`Invalid migration filename: ${filename}`);
    }
    const version = Number(match[1]);
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`Invalid migration version in ${filename}`);
    }
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version: ${version}`);
    }
    if (version > SUPPORTED_SCHEMA_VERSION) {
      throw new Error(
        `Migration ${filename} (${version}) is newer than ${SUPPORTED_SCHEMA_VERSION}.`,
      );
    }
    seenVersions.add(version);
    const sql = readFileSync(join(migrationsDir, filename), 'utf8');
    migrations.push({ version, filename, sql });
  }

  migrations.sort((left, right) => left.version - right.version);
  return migrations;
}

export function openSqliteConnection(
  dbFile: string,
  options?: { readOnly?: boolean },
): DatabaseSync {
  const readOnly = options?.readOnly ?? false;
  if (!readOnly && dbFile !== ':memory:') {
    if (statSync(dbFile, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`SQLite database path is a directory: ${dbFile}`);
    }
    mkdirSync(dirname(dbFile), { recursive: true });
  }

  const db = new DatabaseSync(dbFile, {
    timeout: SQLITE_BUSY_TIMEOUT_MS,
    enableForeignKeyConstraints: true,
    readOnly,
  });
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  db.exec('PRAGMA foreign_keys = ON;');
  if (!readOnly && dbFile !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  return db;
}

function readAppliedVersions(db: DatabaseSync): Set<number> {
  const hasTable = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get() as { ok: number } | undefined;

  if (!hasTable) {
    return new Set<number>();
  }

  const rows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all() as Array<{ version: number }>;

  const versions = new Set<number>();
  for (const row of rows) {
    if (row.version > SUPPORTED_SCHEMA_VERSION) {
      throw new Error(
        `Database schema version ${row.version} is newer than supported version ${SUPPORTED_SCHEMA_VERSION}.`,
      );
    }
    versions.add(row.version);
  }
  return versions;
}

export function runSqliteMigrations(
  db: DatabaseSync,
  options?: { migrationsDir?: string; now?: () => number },
): void {
  const migrationsDir = resolveMigrationsDir(options?.migrationsDir);
  const migrations = loadMigrationFiles(migrationsDir);
  const now = options?.now ?? Date.now;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const applied = readAppliedVersions(db);
    for (const migration of migrations) {
      if (applied.has(migration.version)) {
        continue;
      }
      db.exec(migration.sql);
      db.prepare(
        'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
      ).run(migration.version, new Date(now()).toISOString());
    }
    db.exec('COMMIT;');
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK;');
    }
    throw error;
  }
}

export function openAndMigrateSqliteDatabase(
  dbFile: string,
  options?: { migrationsDir?: string; now?: () => number },
): DatabaseSync {
  const db = openSqliteConnection(dbFile);
  try {
    runSqliteMigrations(db, options);
    return db;
  } catch (error) {
    if (db.isOpen) {
      db.close();
    }
    throw error;
  }
}
