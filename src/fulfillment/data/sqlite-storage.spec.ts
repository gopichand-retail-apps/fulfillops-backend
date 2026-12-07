import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  SUPPORTED_SCHEMA_VERSION,
  openAndMigrateSqliteDatabase,
  openSqliteConnection,
} from './sqlite-migrations';
import { SqliteOrderRepository } from './sqlite-order.repository';
import { seedSyntheticDatabase } from './sqlite-seed';
import { findBackendRoot, resolveStorageConfig } from './storage-config';

describe('SQLite durable warehouse storage (FUL-01, FUL-02)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'fulfillops-sqlite-'): string {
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

  it('validates FULFILLOPS_STORAGE and FULFILLOPS_DB_FILE outside the repo', () => {
    expect(resolveStorageConfig({})).toEqual({ mode: 'memory' });
    expect(resolveStorageConfig({ FULFILLOPS_STORAGE: '  ' })).toEqual({
      mode: 'memory',
    });
    expect(() =>
      resolveStorageConfig({ FULFILLOPS_STORAGE: 'postgres' }),
    ).toThrow('FULFILLOPS_STORAGE');
    expect(() =>
      resolveStorageConfig({ FULFILLOPS_STORAGE: 'sqlite' }),
    ).toThrow('FULFILLOPS_DB_FILE');
    expect(() =>
      resolveStorageConfig({
        FULFILLOPS_STORAGE: 'sqlite',
        FULFILLOPS_DB_FILE: ':memory:',
      }),
    ).toThrow('filesystem');
    expect(() =>
      resolveStorageConfig({
        FULFILLOPS_STORAGE: 'sqlite',
        FULFILLOPS_DB_FILE: resolve('local.db'),
      }),
    ).toThrow('outside');

    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'warehouse.db');
    expect(
      resolveStorageConfig({
        FULFILLOPS_STORAGE: 'sqlite',
        FULFILLOPS_DB_FILE: dbFile,
      }),
    ).toEqual({ mode: 'sqlite', dbFile });
  });

  it('ignores compiled dist/package.json when locating migrations and backend root', () => {
    const tempDir = makeTempDir('fulfillops-root-');
    const distLeaf = join(tempDir, 'dist', 'src', 'fulfillment', 'data');
    mkdirSync(distLeaf, { recursive: true });
    mkdirSync(join(tempDir, 'migrations'), { recursive: true });
    writeFileSync(
      join(tempDir, 'package.json'),
      JSON.stringify({ name: 'fulfillops-backend' }),
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'dist', 'package.json'),
      JSON.stringify({ name: 'fulfillops-backend' }),
      'utf8',
    );

    expect(findBackendRoot(distLeaf)).toBe(resolve(tempDir));
  });

  it('starts empty after 0001_initial.sql, enforces WAL/FK, and refuses newer or invalid schemas', () => {
    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'durable.db');
    const repo = new SqliteOrderRepository(dbFile);

    try {
      expect(repo.listActiveProfiles()).toEqual([]);
      expect(repo.findAll({ warehouseId: 'WH-04' })).toEqual([]);
      expect(repo.summarizeWarehouse('WH-04', Date.now(), 'UTC')).toEqual({
        openOrders: 0,
        readyToPick: 0,
        packedToday: 0,
        slaAtRisk: 0,
      });
    } finally {
      repo.onModuleDestroy();
    }

    const db = new DatabaseSync(dbFile);
    try {
      const journal = db.prepare('PRAGMA journal_mode').get() as {
        journal_mode: string;
      };
      const fk = db.prepare('PRAGMA foreign_keys').get() as {
        foreign_keys: number;
      };
      const migrations = db
        .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
        .all() as Array<{ version: number }>;
      expect(journal.journal_mode.toLowerCase()).toBe('wal');
      expect(fk.foreign_keys).toBe(1);
      expect(migrations.map((row) => row.version)).toEqual([
        SUPPORTED_SCHEMA_VERSION,
      ]);

      db.exec(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (99, '2026-12-06T00:00:00.000Z')",
      );
    } finally {
      db.close();
    }

    expect(() => new SqliteOrderRepository(dbFile)).toThrow('newer');

    const futureDir = makeTempDir('fulfillops-mig-');
    writeFileSync(
      join(futureDir, '0002_future.sql'),
      'CREATE TABLE future_only (id TEXT PRIMARY KEY);',
      'utf8',
    );
    expect(() =>
      openAndMigrateSqliteDatabase(join(tempDir, 'future.db'), {
        migrationsDir: futureDir,
      }),
    ).toThrow('newer');

    const invalidNameDir = makeTempDir('fulfillops-mig-badname-');
    writeFileSync(join(invalidNameDir, 'bad.sql'), 'SELECT 1;', 'utf8');
    expect(() =>
      openAndMigrateSqliteDatabase(join(tempDir, 'badname.db'), {
        migrationsDir: invalidNameDir,
      }),
    ).toThrow('Invalid migration filename');

    const zeroVersionDir = makeTempDir('fulfillops-mig-zero-');
    writeFileSync(join(zeroVersionDir, '0000_zero.sql'), 'SELECT 1;', 'utf8');
    expect(() =>
      openAndMigrateSqliteDatabase(join(tempDir, 'zero.db'), {
        migrationsDir: zeroVersionDir,
      }),
    ).toThrow('Invalid migration version');

    const dupDir = makeTempDir('fulfillops-mig-dup-');
    writeFileSync(join(dupDir, '0001_a.sql'), 'SELECT 1;', 'utf8');
    writeFileSync(join(dupDir, '0001_b.sql'), 'SELECT 1;', 'utf8');
    expect(() =>
      openAndMigrateSqliteDatabase(join(tempDir, 'dup.db'), {
        migrationsDir: dupDir,
      }),
    ).toThrow('Duplicate migration version');

    const dirAsDb = join(tempDir, 'existing-dir');
    mkdirSync(dirAsDb);
    expect(() => openSqliteConnection(dirAsDb)).toThrow('directory');
  });

  it('creates one task on duplicate intake, chunks >200 orders, and enforces append-only work_events', () => {
    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'intake.db');
    seedSyntheticDatabase(dbFile);
    const repo = new SqliteOrderRepository(dbFile);

    try {
      const first = repo.intakeOrder({
        id: 'FO-INT-01',
        warehouseId: 'WH-04',
        businessId: 'biz-retail',
        sourceOrderRef: 'CH-10001',
        orderNumber: 'FO-INT-01',
        priority: 'high',
        channel: 'direct',
        zone: 'A-01',
        promisedAt: '2026-12-07T12:00:00.000Z',
        createdAt: '2026-12-06T12:00:00.000Z',
        requestId: 'intake-req-1',
        items: [
          {
            sku: 'AUR-220',
            name: 'Studio headphones',
            location: 'A-03-14',
            orderedQuantity: 2,
          },
        ],
      });
      const duplicate = repo.intakeOrder({
        id: 'FO-INT-02',
        warehouseId: 'WH-04',
        businessId: 'biz-retail',
        sourceOrderRef: 'CH-10001',
        orderNumber: 'FO-INT-02',
        priority: 'high',
        channel: 'direct',
        zone: 'A-01',
        promisedAt: '2026-12-07T12:00:00.000Z',
        createdAt: '2026-12-06T12:00:00.000Z',
        requestId: 'intake-req-2',
        items: [
          {
            sku: 'AUR-220',
            name: 'Studio headphones',
            location: 'A-03-14',
            orderedQuantity: 2,
          },
        ],
      });

      expect(first.created).toBe(true);
      expect(duplicate.created).toBe(false);
      expect(duplicate.order.id).toBe('FO-INT-01');
      expect(repo.findById('FO-INT-02', 'WH-04')).toBeUndefined();

      for (let i = 0; i < 205; i += 1) {
        repo.intakeOrder({
          id: `FO-BULK-${i}`,
          warehouseId: 'WH-09',
          businessId: 'biz-bulk',
          sourceOrderRef: `BLK-${i}`,
          orderNumber: `FO-BULK-${i}`,
          priority: 'standard',
          channel: 'direct',
          zone: 'S-01',
          promisedAt: '2026-12-07T12:00:00.000Z',
          createdAt: '2026-12-06T12:00:00.000Z',
          items: [
            {
              sku: 'AUR-220',
              name: 'Studio headphones',
              location: 'S-01-01',
              orderedQuantity: 1,
            },
          ],
        });
      }
      expect(repo.findAll({ warehouseId: 'WH-09' }).length).toBeGreaterThan(
        205,
      );
    } finally {
      repo.close();
    }

    const rawDb = new DatabaseSync(dbFile);
    try {
      const countSql =
        "SELECT COUNT(*) AS count FROM work_orders WHERE business_id = 'biz-retail' AND source_order_ref = 'CH-10001'";
      const countRow = rawDb.prepare(countSql).get() as { count: number };
      expect(countRow.count).toBe(1);
      expect(() =>
        rawDb.exec("UPDATE work_events SET label = 'tampered' WHERE id = 1"),
      ).toThrow('append-only');
      expect(() => rawDb.exec('DELETE FROM work_events WHERE id = 1')).toThrow(
        'append-only',
      );
    } finally {
      rawDb.close();
    }
  });

  it('serializes two separate connections picking against one version via barrier without over-picking', async () => {
    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'concurrency.db');
    seedSyntheticDatabase(dbFile);

    const shared = new SharedArrayBuffer(4);
    const barrier = new Int32Array(shared);
    const repoPath = resolve(__dirname, 'sqlite-order.repository.ts');

    const workerScript = `
      const { parentPort, workerData } = require('node:worker_threads');
      require('ts-node').register({ transpileOnly: true });
      const { SqliteOrderRepository } = require(workerData.repoPath);
      const barrierView = new Int32Array(workerData.shared);
      const repo = new SqliteOrderRepository(workerData.dbFile);
      try {
        const arrived = Atomics.add(barrierView, 0, 1) + 1;
        if (arrived < 2) {
          Atomics.wait(barrierView, 0, 1, 5000);
        } else {
          Atomics.notify(barrierView, 0, 2);
        }
        const result = repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: workerData.key,
          action: { action: 'pick', sku: 'ORG-044', quantity: 1, version: 1 },
          requestId: workerData.requestId,
        });
        parentPort.postMessage({ ok: true, version: result.order.version });
      } catch (err) {
        parentPort.postMessage({
          ok: false,
          status: typeof err?.getStatus === 'function' ? err.getStatus() : 500,
          code: err?.getResponse?.()?.code ?? err?.message,
        });
      } finally {
        repo.close();
      }
    `;

    type WorkerOutcome = {
      ok: boolean;
      version?: number;
      status?: number;
      code?: string;
    };

    const runWorker = (key: string, requestId: string) =>
      new Promise<WorkerOutcome>((resolvePromise, rejectPromise) => {
        const worker = new Worker(workerScript, {
          eval: true,
          workerData: { dbFile, repoPath, shared, key, requestId },
        });
        let outcome: WorkerOutcome | undefined;
        worker.once('message', (payload: WorkerOutcome) => {
          outcome = payload;
        });
        worker.once('error', rejectPromise);
        worker.once('exit', (code) => {
          if (outcome !== undefined) {
            resolvePromise(outcome);
            return;
          }
          rejectPromise(new Error(`Worker exited (${code}) without outcome.`));
        });
      });

    const outcomes = await Promise.all([
      runWorker('concurrent-pick-key-1', 'req-conc-1'),
      runWorker('concurrent-pick-key-2', 'req-conc-2'),
    ]);

    const committed = outcomes.filter((o) => o.ok);
    const conflicted = outcomes.filter((o) => !o.ok);
    expect(committed).toHaveLength(1);
    expect(committed[0]?.version).toBe(2);
    expect(conflicted).toHaveLength(1);
    expect(conflicted[0]?.status).toBe(409);
    expect(conflicted[0]?.code).toBe('STALE_ORDER');

    const checkRepo = new SqliteOrderRepository(dbFile);
    try {
      const order = checkRepo.findById('FO-48277', 'WH-04');
      expect(order?.version).toBe(2);
      const pickedQty = order?.items.find(
        (i) => i.sku === 'ORG-044',
      )?.pickedQuantity;
      expect(pickedQty).toBe(1);
      expect(barrier[0]).toBe(2);
    } finally {
      checkRepo.close();
    }
  });
});
