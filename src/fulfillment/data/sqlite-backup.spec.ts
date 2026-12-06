import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { InMemoryOrderRepository } from './order.repository';
import {
  createSqliteBackup,
  verifySqliteRestore,
  type BackupSidecar,
} from './sqlite-backup';
import { SqliteOrderRepository } from './sqlite-order.repository';
import { seedSyntheticDatabase } from './sqlite-seed';

describe('SQLite backup, restore check, and InMemoryOrderRepository', () => {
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

  it('supports warehouse scoping, intake deduplication, and full workflow in InMemoryOrderRepository', () => {
    const repo = new InMemoryOrderRepository();
    expect(repo.listActiveProfiles()).toHaveLength(6);
    expect(repo.findActiveProfile('wh09-packer')?.warehouseId).toBe('WH-09');
    expect(repo.getWarehouse('WH-09')?.timeZone).toBe('America/New_York');
    expect(repo.findById('FO-48291', 'WH-09')).toBeUndefined();

    const first = repo.intakeOrder({
      id: 'FO-MEM-1',
      warehouseId: 'WH-04',
      businessId: 'biz-mem',
      sourceOrderRef: 'REF-MEM-1',
      orderNumber: 'FO-MEM-1',
      priority: 'high',
      channel: 'direct',
      zone: 'A-01',
      promisedAt: '2026-12-07T12:00:00.000Z',
      createdAt: '2026-12-06T12:00:00.000Z',
      items: [
        {
          sku: 'AUR-220',
          name: 'Studio headphones',
          location: 'A-03-14',
          orderedQuantity: 1,
        },
      ],
    });
    const second = repo.intakeOrder({
      id: 'FO-MEM-2',
      warehouseId: 'WH-04',
      businessId: 'biz-mem',
      sourceOrderRef: 'REF-MEM-1',
      orderNumber: 'FO-MEM-2',
      priority: 'high',
      channel: 'direct',
      zone: 'A-01',
      promisedAt: '2026-12-07T12:00:00.000Z',
      createdAt: '2026-12-06T12:00:00.000Z',
      items: [
        {
          sku: 'AUR-220',
          name: 'Studio headphones',
          location: 'A-03-14',
          orderedQuantity: 1,
        },
      ],
    });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);

    const summary = repo.summarizeWarehouse('WH-04', Date.now(), 'UTC');
    expect(summary.openOrders).toBeGreaterThan(0);
    expect(
      repo.findAll({
        warehouseId: 'WH-04',
        status: 'all',
        query: 'headphone',
        limit: 10,
      }),
    ).toHaveLength(2);
    expect(repo.findAll({ warehouseId: 'WH-04', query: 'no-match' })).toEqual(
      [],
    );
    expect(repo.findById('NO-SUCH-ORDER')).toBeUndefined();
    expect(repo.findActiveProfile('nope')).toBeUndefined();
    expect(repo.getWarehouse('NOPE')).toBeUndefined();
    expect(repo.summarizeWarehouse('UNKNOWN-WH', Date.now(), 'UTC')).toEqual({
      openOrders: 0,
      readyToPick: 0,
      packedToday: 0,
      slaAtRisk: 0,
    });
    expect(
      repo.findAll({ warehouseId: 'WH-04', status: 'accepted' }).length,
    ).toBeGreaterThan(0);

    let order = repo.executeAction({
      orderId: 'FO-MEM-1',
      warehouseId: 'WH-04',
      memberId: 'warehouse_manager',
      role: 'warehouse_manager',
      idempotencyKey: 'mem-alloc-001',
      action: { action: 'allocate', version: 1 },
      requestId: 'req-mem-1',
    }).order;
    expect(order.status).toBe('allocated');

    const replay = repo.executeAction({
      orderId: 'FO-MEM-1',
      warehouseId: 'WH-04',
      memberId: 'warehouse_manager',
      role: 'warehouse_manager',
      idempotencyKey: 'mem-alloc-001',
      action: { action: 'allocate', version: 1 },
      requestId: 'req-mem-1',
    });
    expect(replay.replayed).toBe(true);

    expect(() =>
      repo.executeAction({
        orderId: 'FO-MEM-1',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'mem-alloc-001',
        action: { action: 'pack', version: 1 },
        requestId: 'req-mem-1b',
      }),
    ).toThrow(ConflictException);

    order = repo.executeAction({
      orderId: 'FO-MEM-1',
      warehouseId: 'WH-04',
      memberId: 'picker',
      role: 'picker',
      idempotencyKey: 'mem-pick-001',
      action: { action: 'pick', sku: 'AUR-220', quantity: 1, version: 2 },
      requestId: 'req-mem-2',
    }).order;
    order = repo.executeAction({
      orderId: 'FO-MEM-1',
      warehouseId: 'WH-04',
      memberId: 'packer',
      role: 'packer',
      idempotencyKey: 'mem-pack-001',
      action: { action: 'pack', version: 3 },
      requestId: 'req-mem-3',
    }).order;
    order = repo.executeAction({
      orderId: 'FO-MEM-1',
      warehouseId: 'WH-04',
      memberId: 'packer',
      role: 'packer',
      idempotencyKey: 'mem-ship-001',
      action: { action: 'ship', version: 4 },
      requestId: 'req-mem-4',
    }).order;
    order = repo.executeAction({
      orderId: 'FO-MEM-1',
      warehouseId: 'WH-04',
      memberId: 'warehouse_manager',
      role: 'warehouse_manager',
      idempotencyKey: 'mem-ret-001',
      action: {
        action: 'return',
        reason: 'customer_changed_mind',
        version: 5,
      },
      requestId: 'req-mem-5',
    }).order;
    expect(order.status).toBe('returned');

    expect(() =>
      repo.executeAction({
        orderId: 'FO-90101',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'mem-missing-wh',
        action: { action: 'allocate', version: 1 },
        requestId: 'req-mem-6',
      }),
    ).toThrow(NotFoundException);

    expect(() =>
      repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'picker',
        role: 'picker',
        idempotencyKey: 'mem-wrong-role',
        action: { action: 'allocate', version: 1 },
        requestId: 'req-mem-7',
      }),
    ).toThrow(ForbiddenException);

    expect(() =>
      repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'mem-stale-ver',
        action: { action: 'allocate', version: 99 },
        requestId: 'req-mem-8',
      }),
    ).toThrow(ConflictException);

    repo.revokeMembership('warehouse_manager', 'WH-04');
    expect(
      repo.hasActiveMembership(
        'warehouse_manager',
        'WH-04',
        'warehouse_manager',
      ),
    ).toBe(false);
    expect(() =>
      repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'mem-revoked-001',
        action: { action: 'allocate', version: 1 },
        requestId: 'req-mem-9',
      }),
    ).toThrow(NotFoundException);
  });
});
