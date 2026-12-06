import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { apiCorsOptions } from './../src/common/api-cors.config';
import { ApiExceptionFilter } from './../src/common/api-exception.filter';
import { requestContextMiddleware } from './../src/common/request-context.middleware';
import { seedSyntheticDatabase } from './../src/fulfillment/data/sqlite-seed';

async function startConfiguredApp(): Promise<INestApplication<App>> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleFixture.createNestApplication<INestApplication<App>>();
  app.setGlobalPrefix('api/v1');
  app.enableCors(apiCorsOptions);
  app.use(requestContextMiddleware);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  return app;
}

describe('FulfillOps SQLite durability & warehouse membership (e2e)', () => {
  const tempDirs: string[] = [];
  const origStorage = process.env.FULFILLOPS_STORAGE;
  const origDbFile = process.env.FULFILLOPS_DB_FILE;
  const origTimeZone = process.env.WAREHOUSE_TIME_ZONE;

  function makeDbFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fulfillops-e2e-sql-'));
    tempDirs.push(dir);
    return join(dir, 'warehouse.db');
  }

  afterEach(() => {
    if (origStorage === undefined) delete process.env.FULFILLOPS_STORAGE;
    else process.env.FULFILLOPS_STORAGE = origStorage;
    if (origDbFile === undefined) delete process.env.FULFILLOPS_DB_FILE;
    else process.env.FULFILLOPS_DB_FILE = origDbFile;
    if (origTimeZone === undefined) delete process.env.WAREHOUSE_TIME_ZONE;
    else process.env.WAREHOUSE_TIME_ZONE = origTimeZone;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists mid-pick state, version, audit, and replay across an API restart', async () => {
    const dbFile = makeDbFile();
    seedSyntheticDatabase(dbFile);
    process.env.FULFILLOPS_STORAGE = 'sqlite';
    process.env.FULFILLOPS_DB_FILE = dbFile;

    const app1 = await startConfiguredApp();
    try {
      const picker1 = request.agent(app1.getHttpServer());
      await picker1
        .post('/api/v1/auth/session')
        .send({ profileId: 'picker' })
        .expect(201);

      const firstPick = await picker1
        .post('/api/v1/orders/FO-48277/actions')
        .set('idempotency-key', 'restart-mid-pick-key-1')
        .send({ action: 'pick', sku: 'ORG-044', quantity: 1, version: 1 })
        .expect(201);

      const firstData = (
        firstPick.body as {
          data: {
            replayed: boolean;
            order: {
              version: number;
              items: Array<{ sku: string; pickedQuantity: number }>;
            };
          };
        }
      ).data;
      expect(firstData.replayed).toBe(false);
      expect(firstData.order.version).toBe(2);
      expect(
        firstData.order.items.find((i) => i.sku === 'ORG-044')?.pickedQuantity,
      ).toBe(1);
    } finally {
      await app1.close();
    }

    const app2 = await startConfiguredApp();
    try {
      const picker2 = request.agent(app2.getHttpServer());
      await picker2
        .post('/api/v1/auth/session')
        .send({ profileId: 'picker' })
        .expect(201);

      const detail = await picker2.get('/api/v1/orders/FO-48277').expect(200);
      const orderAfterRestart = (
        detail.body as {
          data: {
            version: number;
            items: Array<{ sku: string; pickedQuantity: number }>;
            events: Array<{ event: string }>;
          };
        }
      ).data;
      expect(orderAfterRestart.version).toBe(2);
      expect(
        orderAfterRestart.items.find((i) => i.sku === 'ORG-044')
          ?.pickedQuantity,
      ).toBe(1);
      expect(orderAfterRestart.events[0]?.event).toBe('fulfillment.pick');

      const replayed = await picker2
        .post('/api/v1/orders/FO-48277/actions')
        .set('idempotency-key', 'restart-mid-pick-key-1')
        .send({ action: 'pick', sku: 'ORG-044', quantity: 1, version: 1 })
        .expect(201);
      const replayData = (
        replayed.body as {
          data: { replayed: boolean; order: { version: number } };
        }
      ).data;
      expect(replayData.replayed).toBe(true);
      expect(replayData.order.version).toBe(2);

      const nextPick = await picker2
        .post('/api/v1/orders/FO-48277/actions')
        .set('idempotency-key', 'restart-mid-pick-key-2')
        .send({ action: 'pick', sku: 'ORG-044', quantity: 1, version: 2 })
        .expect(201);
      const nextData = (
        nextPick.body as {
          data: {
            replayed: boolean;
            order: {
              version: number;
              items: Array<{ sku: string; pickedQuantity: number }>;
            };
          };
        }
      ).data;
      expect(nextData.replayed).toBe(false);
      expect(nextData.order.version).toBe(3);
      expect(
        nextData.order.items.find((i) => i.sku === 'ORG-044')?.pickedQuantity,
      ).toBe(2);
    } finally {
      await app2.close();
    }
  });

  it('denies anonymous reads and returns 404 for wrong warehouse or removed member', async () => {
    const dbFile = makeDbFile();
    seedSyntheticDatabase(dbFile);
    process.env.FULFILLOPS_STORAGE = 'sqlite';
    process.env.FULFILLOPS_DB_FILE = dbFile;

    const app = await startConfiguredApp();
    try {
      await request(app.getHttpServer()).get('/api/v1/orders').expect(401);
      await request(app.getHttpServer()).get('/api/v1/summary').expect(401);
      await request(app.getHttpServer())
        .get('/api/v1/orders/FO-48291')
        .expect(401);
      await request(app.getHttpServer()).get('/api/v1/returns').expect(401);

      const otherManager = request.agent(app.getHttpServer());
      await otherManager
        .post('/api/v1/auth/session')
        .send({ profileId: 'wh09-warehouse_manager' })
        .expect(201);

      const wrongList = await otherManager
        .get('/api/v1/orders?warehouseId=WH-04')
        .expect(404);
      expect((wrongList.body as { code: string }).code).toBe('ORDER_NOT_FOUND');

      const wrongDetail = await otherManager
        .get('/api/v1/orders/FO-48291')
        .expect(404);
      expect((wrongDetail.body as { code: string }).code).toBe(
        'ORDER_NOT_FOUND',
      );

      const wrongAction = await otherManager
        .post('/api/v1/orders/FO-48291/actions')
        .set('idempotency-key', 'cross-wh-action-1')
        .send({ action: 'allocate', version: 1 })
        .expect(404);
      expect((wrongAction.body as { code: string }).code).toBe(
        'ORDER_NOT_FOUND',
      );

      const wh04Picker = request.agent(app.getHttpServer());
      await wh04Picker
        .post('/api/v1/auth/session')
        .send({ profileId: 'picker' })
        .expect(201);
      await wh04Picker.get('/api/v1/orders').expect(200);
      await wh04Picker.get('/api/v1/orders/FO-48277').expect(200);

      const raw = new DatabaseSync(dbFile);
      try {
        raw.exec(
          "UPDATE warehouse_memberships SET revoked_at = '2026-12-06T08:00:00.000Z' WHERE member_id = 'picker'",
        );
      } finally {
        raw.close();
      }

      await wh04Picker.get('/api/v1/orders').expect(404);
      await wh04Picker.get('/api/v1/orders/FO-48277').expect(404);
      await wh04Picker
        .post('/api/v1/orders/FO-48277/actions')
        .set('idempotency-key', 'revoked-pick-action-1')
        .send({ action: 'pick', sku: 'LMP-406', quantity: 1, version: 1 })
        .expect(404);

      await request(app.getHttpServer())
        .post('/api/v1/auth/session')
        .send({ profileId: 'picker' })
        .expect(401);

      const wh04Manager = request.agent(app.getHttpServer());
      await wh04Manager
        .post('/api/v1/auth/session')
        .send({ profileId: 'warehouse_manager' })
        .expect(201);
      const untouched1 = await wh04Manager
        .get('/api/v1/orders/FO-48291')
        .expect(200);
      const untouched2 = await wh04Manager
        .get('/api/v1/orders/FO-48277')
        .expect(200);
      expect(
        (untouched1.body as { data: { version: number; status: string } }).data,
      ).toMatchObject({ version: 1, status: 'accepted' });
      expect(
        (untouched2.body as { data: { version: number; status: string } }).data,
      ).toMatchObject({ version: 1, status: 'allocated' });
    } finally {
      await app.close();
    }
  });

  it('uses each warehouse time_zone for packedToday in GET /summary', async () => {
    const dbFile = makeDbFile();
    process.env.WAREHOUSE_TIME_ZONE = 'Pacific/Auckland';
    seedSyntheticDatabase(dbFile, { defaultTimeZone: 'Pacific/Auckland' });

    const nowMs = Date.now();
    const raw = new DatabaseSync(dbFile);
    try {
      // Update WH-09 time zone to Pacific/Honolulu (-10) while WH-04 is Pacific/Auckland (+12/+13)
      // Pick a UTC hour where Auckland and Honolulu are on different calendar dates
      raw.exec(
        "UPDATE warehouses SET time_zone = 'Pacific/Honolulu' WHERE id = 'WH-09'",
      );
      const nowUtcHour = new Date(nowMs).getUTCHours();
      const crossDayInstant =
        nowUtcHour >= 11
          ? new Date(nowMs - 2 * 60 * 60_000).toISOString()
          : new Date(nowMs + 2 * 60 * 60_000).toISOString();
      raw
        .prepare(
          "UPDATE packages SET packed_at = ? WHERE order_id = 'FO-48214'",
        )
        .run(crossDayInstant);
    } finally {
      raw.close();
    }

    process.env.FULFILLOPS_STORAGE = 'sqlite';
    process.env.FULFILLOPS_DB_FILE = dbFile;
    const app = await startConfiguredApp();
    try {
      const wh04 = request.agent(app.getHttpServer());
      await wh04
        .post('/api/v1/auth/session')
        .send({ profileId: 'picker' })
        .expect(201);
      const summary04 = await wh04.get('/api/v1/summary').expect(200);

      const wh09 = request.agent(app.getHttpServer());
      await wh09
        .post('/api/v1/auth/session')
        .send({ profileId: 'wh09-picker' })
        .expect(201);
      const summary09 = await wh09.get('/api/v1/summary').expect(200);

      const data04 = (summary04.body as { data: { packedToday: number } }).data;
      const data09 = (summary09.body as { data: { packedToday: number } }).data;
      expect(data04.packedToday).toBeGreaterThanOrEqual(1);
      expect(data09.packedToday).toBe(0);
    } finally {
      await app.close();
    }
  });
});
