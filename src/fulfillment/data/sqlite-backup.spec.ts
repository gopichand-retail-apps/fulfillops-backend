import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createSqliteBackup,
  verifySqliteRestore,
  type BackupSidecar,
} from './sqlite-backup';
import { SqliteOrderRepository } from './sqlite-order.repository';
import { seedSyntheticDatabase } from './sqlite-seed';

describe('SQLite backup and restore check', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'fulfillops-backup-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates a VACUUM INTO backup with sidecar counts and fails restore check on tampered or invalid inputs', () => {
    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'live.db');
    seedSyntheticDatabase(dbFile);

    const repo = new SqliteOrderRepository(dbFile);
    try {
      repo.executeAction({
        orderId: 'FO-48277',
        warehouseId: 'WH-04',
        memberId: 'picker',
        role: 'picker',
        idempotencyKey: 'backup-pick-key-01',
        action: { action: 'pick', sku: 'ORG-044', quantity: 1, version: 1 },
        requestId: 'backup-req-01',
      });
    } finally {
      repo.close();
    }

    const backupPath = join(tempDir, 'backup.db');
    const sidecarPath = join(tempDir, 'backup.counts.json');
    expect(() =>
      createSqliteBackup({
        dbFile,
        backupPath: dbFile,
        sidecarPath,
      }),
    ).toThrow('distinct');
    expect(() =>
      createSqliteBackup({
        dbFile: join(tempDir, 'missing.db'),
        backupPath,
        sidecarPath,
      }),
    ).toThrow('does not exist');

    const manifest = createSqliteBackup({ dbFile, backupPath, sidecarPath });
    expect(manifest.counts.orders).toBeGreaterThanOrEqual(8);
    expect(manifest.counts.replayRows).toBe(1);

    expect(() =>
      createSqliteBackup({ dbFile, backupPath, sidecarPath }),
    ).toThrow('already exists');

    const verified = verifySqliteRestore({
      backupPath,
      sidecarPath,
      tempDir: makeTempDir('fulfillops-restore-'),
    });
    expect(verified.counts).toEqual(manifest.counts);

    const tamperedDb = join(tempDir, 'tampered.db');
    const tamperedSidecar = join(tempDir, 'tampered.counts.json');
    createSqliteBackup({
      dbFile,
      backupPath: tamperedDb,
      sidecarPath: tamperedSidecar,
    });
    const tamperConn = new DatabaseSync(tamperedDb);
    try {
      tamperConn.exec(
        "UPDATE work_lines SET picked_quantity = picked_quantity + 1 WHERE order_id = 'FO-48277' AND sku = 'ORG-044'",
      );
    } finally {
      tamperConn.close();
    }
    expect(() =>
      verifySqliteRestore({
        backupPath: tamperedDb,
        sidecarPath: tamperedSidecar,
      }),
    ).toThrow('sumPickedQuantity');

    const fkDb = join(tempDir, 'fk-bad.db');
    const fkSidecar = join(tempDir, 'fk-bad.counts.json');
    createSqliteBackup({ dbFile, backupPath: fkDb, sidecarPath: fkSidecar });
    const fkConn = new DatabaseSync(fkDb);
    try {
      fkConn.exec('PRAGMA foreign_keys = OFF;');
      fkConn.exec(
        'INSERT INTO work_lines (order_id, sku, name, location, ordered_quantity, picked_quantity) ' +
          "VALUES ('NO-SUCH-ORDER', 'X', 'Bad', 'Z', 1, 0)",
      );
    } finally {
      fkConn.close();
    }
    expect(() =>
      verifySqliteRestore({ backupPath: fkDb, sidecarPath: fkSidecar }),
    ).toThrow('foreign_key_check');

    const badSidecar = join(tempDir, 'bad.counts.json');
    writeFileSync(badSidecar, '{"formatVersion":2}', 'utf8');
    expect(() =>
      verifySqliteRestore({ backupPath, sidecarPath: badSidecar }),
    ).toThrow('Invalid backup counts sidecar');

    const badMigSidecar = join(tempDir, 'bad-mig.counts.json');
    const originalSidecar = JSON.parse(
      readFileSync(sidecarPath, 'utf8'),
    ) as BackupSidecar;
    writeFileSync(
      badMigSidecar,
      JSON.stringify({ ...originalSidecar, schemaMigrations: [1, 2] }),
      'utf8',
    );
    expect(() =>
      verifySqliteRestore({ backupPath, sidecarPath: badMigSidecar }),
    ).toThrow('schema_migrations mismatch');

    expect(() =>
      createSqliteBackup({
        dbFile,
        backupPath: join(tempDir, 'bad\0backup.db'),
        sidecarPath: join(tempDir, 'bad-nul.counts.json'),
      }),
    ).toThrow('NUL');

    const corruptBytesDb = join(tempDir, 'corrupt-bytes.db');
    writeFileSync(corruptBytesDb, 'not-a-valid-sqlite-file', 'utf8');
    expect(() =>
      verifySqliteRestore({
        backupPath: corruptBytesDb,
        sidecarPath,
      }),
    ).toThrow();

    const corruptDb = join(tempDir, 'corrupt.db');
    const corruptSidecar = join(tempDir, 'corrupt.counts.json');
    createSqliteBackup({
      dbFile,
      backupPath: corruptDb,
      sidecarPath: corruptSidecar,
    });
    const emptyMigConn = new DatabaseSync(corruptDb);
    try {
      emptyMigConn.exec('DELETE FROM schema_migrations;');
    } finally {
      emptyMigConn.close();
    }
    expect(() =>
      verifySqliteRestore({
        backupPath: corruptDb,
        sidecarPath: corruptSidecar,
      }),
    ).toThrow('Unsupported or empty');

    expect(() =>
      verifySqliteRestore({
        backupPath: join(tempDir, 'nope.db'),
        sidecarPath,
      }),
    ).toThrow('does not exist');
    expect(() =>
      verifySqliteRestore({
        backupPath,
        sidecarPath: join(tempDir, 'nope.json'),
      }),
    ).toThrow('does not exist');
  });
});
