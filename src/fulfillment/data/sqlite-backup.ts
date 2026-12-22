import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  SUPPORTED_SCHEMA_VERSION,
  openSqliteConnection,
} from './sqlite-migrations';

export type BackupCounts = {
  orders: number;
  lines: number;
  events: number;
  replayRows: number;
  sumPickedQuantity: number;
  maxVersion: number;
};

export type BackupSidecar = {
  formatVersion: 1;
  createdAt: string;
  backupFile: string;
  schemaMigrations: number[];
  counts: BackupCounts;
};

type IntegrityRow = { integrity_check: string };
type CountRow = { count: number };
type SumRow = { total: number };
type MaxVersionRow = { maxVersion: number };
type MigrationRow = { version: number };

function escapeSqliteString(value: string): string {
  return value.replaceAll("'", "''");
}

function normalizePath(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertDistinctPaths(
  dbFile: string,
  backupPath: string,
  sidecarPath: string,
): void {
  for (const candidate of [dbFile, backupPath, sidecarPath]) {
    if (candidate.includes('\0')) {
      throw new Error('SQLite path cannot contain NUL bytes.');
    }
  }
  const normalized = new Set([
    normalizePath(dbFile),
    normalizePath(`${dbFile}-wal`),
    normalizePath(`${dbFile}-shm`),
    normalizePath(backupPath),
    normalizePath(sidecarPath),
  ]);
  if (normalized.size !== 5) {
    throw new Error(
      'Backup, sidecar, and database paths must all be distinct.',
    );
  }
}

function collectDatabaseChecks(db: DatabaseSync): {
  schemaMigrations: number[];
  counts: BackupCounts;
} {
  const integrityRows = db
    .prepare('PRAGMA integrity_check')
    .all() as IntegrityRow[];
  if (
    integrityRows.length !== 1 ||
    integrityRows[0]?.integrity_check !== 'ok'
  ) {
    throw new Error('SQLite integrity_check failed.');
  }

  const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
  if (fkViolations.length > 0) {
    throw new Error(
      `SQLite foreign_key_check found ${fkViolations.length} violation(s).`,
    );
  }

  const schemaMigrations = (
    db
      .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
      .all() as MigrationRow[]
  ).map((row) => row.version);
  if (
    schemaMigrations.length === 0 ||
    schemaMigrations.some((version) => version > SUPPORTED_SCHEMA_VERSION)
  ) {
    throw new Error('Unsupported or empty schema_migrations in backup.');
  }

  const orders = (
    db.prepare('SELECT COUNT(*) AS count FROM work_orders').get() as CountRow
  ).count;
  const lines = (
    db.prepare('SELECT COUNT(*) AS count FROM work_lines').get() as CountRow
  ).count;
  const events = (
    db.prepare('SELECT COUNT(*) AS count FROM work_events').get() as CountRow
  ).count;
  const replayRows = (
    db.prepare('SELECT COUNT(*) AS count FROM replay_results').get() as CountRow
  ).count;
  const sumPickedQuantity = (
    db
      .prepare(
        'SELECT COALESCE(SUM(picked_quantity), 0) AS total FROM work_lines',
      )
      .get() as SumRow
  ).total;
  const maxVersion = (
    db
      .prepare(
        'SELECT COALESCE(MAX(version), 0) AS maxVersion FROM work_orders',
      )
      .get() as MaxVersionRow
  ).maxVersion;

  return {
    schemaMigrations,
    counts: {
      orders,
      lines,
      events,
      replayRows,
      sumPickedQuantity,
      maxVersion,
    },
  };
}

export function createSqliteBackup(options: {
  dbFile: string;
  backupPath: string;
  sidecarPath: string;
}): BackupSidecar {
  const dbFile = resolve(options.dbFile);
  const backupPath = resolve(options.backupPath);
  const sidecarPath = resolve(options.sidecarPath);

  assertDistinctPaths(dbFile, backupPath, sidecarPath);
  if (!existsSync(dbFile)) {
    throw new Error(`Source SQLite database does not exist: ${dbFile}`);
  }
  if (existsSync(backupPath) || existsSync(sidecarPath)) {
    throw new Error(
      'Backup or sidecar destination already exists; supply fresh paths.',
    );
  }

  mkdirSync(dirname(backupPath), { recursive: true });
  mkdirSync(dirname(sidecarPath), { recursive: true });

  const suffix = `.tmp-${process.pid}-${Date.now()}`;
  const tempBackup = `${backupPath}${suffix}`;
  const tempSidecar = `${sidecarPath}${suffix}`;

  try {
    const liveDb = openSqliteConnection(dbFile);
    try {
      liveDb.exec(`VACUUM INTO '${escapeSqliteString(tempBackup)}'`);
    } finally {
      liveDb.close();
    }

    const snapshotDb = openSqliteConnection(tempBackup, { readOnly: true });
    let snapshot: ReturnType<typeof collectDatabaseChecks>;
    try {
      snapshot = collectDatabaseChecks(snapshotDb);
    } finally {
      snapshotDb.close();
    }

    const sidecar: BackupSidecar = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      backupFile: basename(backupPath),
      schemaMigrations: snapshot.schemaMigrations,
      counts: snapshot.counts,
    };

    writeFileSync(tempSidecar, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
    renameSync(tempBackup, backupPath);
    renameSync(tempSidecar, sidecarPath);
    return sidecar;
  } catch (error) {
    rmSync(tempBackup, { force: true });
    rmSync(tempSidecar, { force: true });
    throw error;
  }
}

function parseSidecar(sidecarPath: string): BackupSidecar {
  const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8')) as BackupSidecar;
  if (
    parsed.formatVersion !== 1 ||
    !Array.isArray(parsed.schemaMigrations) ||
    !parsed.counts
  ) {
    throw new Error('Invalid backup counts sidecar.');
  }
  return parsed;
}

function assertBackupMatchesSidecar(
  db: DatabaseSync,
  sidecar: BackupSidecar,
): void {
  const actual = collectDatabaseChecks(db);
  const actualMigs = JSON.stringify(actual.schemaMigrations);
  const expectedMigs = JSON.stringify(sidecar.schemaMigrations);
  if (actualMigs !== expectedMigs) {
    throw new Error(
      `schema_migrations mismatch: expected ${expectedMigs}, got ${actualMigs}`,
    );
  }

  const countKeys: Array<keyof BackupCounts> = [
    'orders',
    'lines',
    'events',
    'replayRows',
    'sumPickedQuantity',
    'maxVersion',
  ];
  for (const key of countKeys) {
    if (actual.counts[key] !== sidecar.counts[key]) {
      throw new Error(
        `Restore count mismatch for ${key}: expected ${sidecar.counts[key]}, got ${actual.counts[key]}`,
      );
    }
  }
}

export function verifySqliteRestore(options: {
  backupPath: string;
  sidecarPath: string;
  tempDir?: string;
}): BackupSidecar {
  const backupPath = resolve(options.backupPath);
  const sidecarPath = resolve(options.sidecarPath);
  if (!existsSync(backupPath)) {
    throw new Error(`Backup file does not exist: ${backupPath}`);
  }
  if (!existsSync(sidecarPath)) {
    throw new Error(`Backup sidecar does not exist: ${sidecarPath}`);
  }

  const sidecar = parseSidecar(sidecarPath);
  const verifyRoot = options.tempDir
    ? mkdtempSync(join(resolve(options.tempDir), 'verify-'))
    : mkdtempSync(join(dirname(backupPath), '.restore-check-'));
  const restoredFile = join(verifyRoot, 'restored.db');

  try {
    copyFileSync(backupPath, restoredFile);
    const db = openSqliteConnection(restoredFile, { readOnly: true });
    try {
      assertBackupMatchesSidecar(db, sidecar);
      return sidecar;
    } finally {
      db.close();
    }
  } finally {
    rmSync(verifyRoot, { recursive: true, force: true });
  }
}
