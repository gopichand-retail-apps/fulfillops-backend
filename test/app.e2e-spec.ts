import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { configureFulfillOpsApp } from './../src/app-setup';
import {
  ExceptionFilterTestController,
  readData,
  readDataRecord,
  readErrorCode,
  readOrderList,
  readStringProperty,
  readSummary,
} from './app-e2e-helpers';

describe('FulfillOps API (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ExceptionFilterTestController],
    }).compile();

    app = moduleFixture.createNestApplication({ bodyParser: false });
    configureFulfillOpsApp(app);
    await app.init();
  });

  async function loginAgent(profileId = 'picker') {
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/v1/auth/session').send({ profileId }).expect(201);
    return agent;
  }

  it('returns seeded metrics with a matching request ID', async () => {
    const agent = await loginAgent();
    const response = await agent.get('/api/v1/summary').expect(200);
    const summary = readSummary(response.body);

    expect(summary.openOrders).toBeGreaterThan(0);
    expect(summary.requestId).toBe(response.headers['x-request-id']);
  });

  it('returns a correlated health status', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/health')
      .expect(200);
    expect(readDataRecord(response.body)).toEqual({ status: 'ok' });
    expect(readStringProperty(response.headers, 'x-request-id')).toBe(
      readStringProperty(response.body, 'requestId'),
    );
  });

  it('accepts a safe request ID and replaces an invalid one', async () => {
    const agent = await loginAgent();
    const accepted = await agent
      .get('/api/v1/summary')
      .set('x-request-id', 'request-id-0001')
      .expect(200);
    expect(accepted.headers['x-request-id']).toBe('request-id-0001');

    const rejected = await agent
      .get('/api/v1/summary')
      .set('x-request-id', 'not a safe request id')
      .expect(200);
    expect(rejected.headers['x-request-id']).not.toBe('not a safe request id');

    const packageVersion = process.env.npm_package_version;
    try {
      delete process.env.npm_package_version;
      await agent.get('/api/v1/summary').expect(200);
      process.env.npm_package_version = '0.1.0-test';
      await agent.get('/api/v1/summary').expect(200);
    } finally {
      if (packageVersion === undefined) delete process.env.npm_package_version;
      else process.env.npm_package_version = packageVersion;
    }
  });

  it('returns a safe generic error and filters validation details', async () => {
    const internalError = await request(app.getHttpServer())
      .get('/api/v1/__test/internal-error')
      .expect(500);
    expect(readErrorCode(internalError.body)).toBe('INTERNAL_ERROR');
    const internalMessage = readStringProperty(internalError.body, 'message');
    expect(internalMessage).toBe('Internal server error');
    expect(internalMessage).not.toContain('Private implementation detail');

    const stringError = await request(app.getHttpServer())
      .get('/api/v1/__test/string-error')
      .expect(400);
    expect(readErrorCode(stringError.body)).toBe('REQUEST_ERROR');
    expect(readStringProperty(stringError.body, 'message')).toBe(
      'Malformed request.',
    );

    const detailsError = await request(app.getHttpServer())
      .get('/api/v1/__test/details-error')
      .expect(400);
    expect(detailsError.body).toMatchObject({
      code: 'FIELD_INVALID',
      message: 'One or more fields are invalid.',
      details: ['field-a', 'field-b'],
    });

    const fallbackError = await request(app.getHttpServer())
      .get('/api/v1/__test/fallback-error')
      .expect(400);
    expect(fallbackError.body).toMatchObject({
      code: 'REQUEST_ERROR',
      message: 'Request failed',
    });
  });

  it('serves bounded order, detail, and return reads', async () => {
    const agent = await loginAgent();
    const list = await agent
      .get('/api/v1/orders?status=accepted&q=headphones&limit=10')
      .expect(200);
    const orders = readOrderList(list.body);
    expect(orders.length).toBeGreaterThan(0);

    const orderId = orders[0]?.id;
    if (typeof orderId !== 'string')
      throw new Error('Expected seeded order ID.');
    const detail = await agent
      .get(`/api/v1/orders/${encodeURIComponent(orderId)}`)
      .expect(200);
    expect(readDataRecord(detail.body).id).toBe(orderId);
    expect(
      readOrderList(
        (await agent.get('/api/v1/returns').expect(200)).body,
      ).every((order) => order.status === 'returned'),
    ).toBe(true);

    const invalidLimit = await agent.get('/api/v1/orders?limit=51').expect(400);
    expect(readErrorCode(invalidLimit.body)).toBe('REQUEST_ERROR');
    const missingOrder = await agent.get('/api/v1/orders/FO-00000').expect(404);
    expect(readErrorCode(missingOrder.body)).toBe('ORDER_NOT_FOUND');
  });

  it('serves synthetic profiles across two warehouses without exposing role credentials', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/auth/profiles')
      .expect(200);
    const profiles = readData(response.body) as Array<Record<string, unknown>>;

    expect(profiles).toHaveLength(6);
    expect(profiles.map((p) => p.id)).toEqual([
      'picker',
      'packer',
      'warehouse_manager',
      'wh09-picker',
      'wh09-packer',
      'wh09-warehouse_manager',
    ]);
    expect(profiles[0]).toMatchObject({
      id: 'picker',
      role: 'picker',
      warehouseId: 'WH-04',
      warehouseName: 'North DC',
      timeZone: 'UTC',
    });
    expect(profiles[3]).toMatchObject({
      id: 'wh09-picker',
      role: 'picker',
      warehouseId: 'WH-09',
      warehouseName: 'South DC',
      timeZone: 'America/New_York',
    });
  });

  it('issues a local session and rejects unknown profile IDs', async () => {
    const manager = request.agent(app.getHttpServer());
    const issued = await manager
      .post('/api/v1/auth/session')
      .send({ profileId: 'warehouse_manager' })
      .expect(201);
    expect(readDataRecord(issued.body).profile).toEqual({
      id: 'warehouse_manager',
      role: 'warehouse_manager',
      warehouseId: 'WH-04',
      warehouseName: 'North DC',
      timeZone: 'UTC',
    });
    expect(issued.headers['set-cookie'][0]).toContain('HttpOnly');
    expect(issued.headers['set-cookie'][0]).toContain('SameSite=Lax');

    await request(app.getHttpServer())
      .post('/api/v1/auth/session')
      .send({ profileId: '' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/auth/session')
      .send({ profileId: 'administrator' })
      .expect(401);
  });

  it('revokes the active session during logout', async () => {
    const picker = request.agent(app.getHttpServer());
    await picker
      .post('/api/v1/auth/session')
      .send({ profileId: 'picker' })
      .expect(201);
    await picker.post('/api/v1/auth/logout').expect(201);

    await picker
      .post('/api/v1/orders/FO-48291/actions')
      .set('idempotency-key', 'after-logout-action-01')
      .send({ action: 'pick', sku: 'AUR-220', quantity: 1, version: 1 })
      .expect(401);
  });

  it('revokes a synthetic session on logout', async () => {
    const picker = request.agent(app.getHttpServer());
    await picker
      .post('/api/v1/auth/session')
      .send({ profileId: 'picker' })
      .expect(201);
    await picker.post('/api/v1/auth/logout').expect(201);

    await picker
      .post('/api/v1/orders/FO-48291/actions')
      .set('idempotency-key', 'after-logout-action-01')
      .send({ action: 'pick', sku: 'AUR-220', quantity: 1, version: 1 })
      .expect(401);
  });

  it('does not trust a client-supplied role without a server session', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/orders/FO-48291/actions')
      .set('x-demo-role', 'warehouse_manager')
      .set('idempotency-key', 'client-role-header-001')
      .send({ action: 'allocate', version: 1 })
      .expect(401);
  });

  it('authorizes workflow actions from the server session profile', async () => {
    const picker = request.agent(app.getHttpServer());
    await picker
      .post('/api/v1/auth/session')
      .send({ profileId: 'picker' })
      .expect(201);
    const denied = await picker
      .post('/api/v1/orders/FO-48291/actions')
      .set('idempotency-key', 'picker-cannot-allocate-01')
      .send({ action: 'allocate', version: 1 })
      .expect(403);
    expect(readErrorCode(denied.body)).toBe('ROLE_NOT_ALLOWED');

    const manager = request.agent(app.getHttpServer());
    await manager
      .post('/api/v1/auth/session')
      .send({ profileId: 'warehouse_manager' })
      .expect(201);
    await manager
      .post('/api/v1/orders/FO-48291/actions')
      .set('idempotency-key', 'manager-allocates-order-01')
      .send({ action: 'allocate', version: 1 })
      .expect(201);
  });

  it('allows the frontend origin and credentialed action headers during preflight', async () => {
    const response = await request(app.getHttpServer())
      .options('/api/v1/orders/FO-48291/actions')
      .set('Origin', 'http://127.0.0.1:5201')
      .set('Access-Control-Request-Method', 'POST')
      .set(
        'Access-Control-Request-Headers',
        'content-type,idempotency-key,x-request-id',
      )
      .expect(204);

    expect(response.headers['access-control-allow-origin']).toBe(
      'http://127.0.0.1:5201',
    );
    expect(response.headers['access-control-allow-headers']).toContain(
      'Idempotency-Key',
    );
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('allows the isolated Playwright frontend origin', async () => {
    const agent = await loginAgent();
    const response = await agent
      .get('/api/v1/summary')
      .set('Origin', 'http://127.0.0.1:5203')
      .expect(200);

    expect(response.headers['access-control-allow-origin']).toBe(
      'http://127.0.0.1:5203',
    );
  });

  it('does not grant CORS access to other portfolio apps', async () => {
    const agent = await loginAgent();
    const response = await agent
      .get('/api/v1/summary')
      .set('Origin', 'http://127.0.0.1:5401')
      .expect(200);

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects packing before picking is complete', async () => {
    const packer = request.agent(app.getHttpServer());
    await packer
      .post('/api/v1/auth/session')
      .send({ profileId: 'packer' })
      .expect(201);

    await packer
      .post('/api/v1/orders/FO-48291/actions')
      .set('idempotency-key', 'e2e-pack-before-pick')
      .send({ action: 'pack', version: 1 })
      .expect(409)
      .expect(({ body }) => {
        expect(readErrorCode(body)).toBe('INVALID_TRANSITION');
      });
  });

  afterEach(async () => {
    await app.close();
  });
});

describe('FulfillOps API warehouse time zone setting (e2e)', () => {
  const original = process.env.WAREHOUSE_TIME_ZONE;

  afterEach(() => {
    if (original === undefined) delete process.env.WAREHOUSE_TIME_ZONE;
    else process.env.WAREHOUSE_TIME_ZONE = original;
  });

  it('refuses to start when WAREHOUSE_TIME_ZONE is not an IANA zone', async () => {
    process.env.WAREHOUSE_TIME_ZONE = 'Mars/Olympus';

    await expect(
      Test.createTestingModule({ imports: [AppModule] }).compile(),
    ).rejects.toThrow('WAREHOUSE_TIME_ZONE must be a valid IANA time zone.');
  });

  it('serves the summary with a configured warehouse zone', async () => {
    process.env.WAREHOUSE_TIME_ZONE = 'Pacific/Auckland';
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleFixture.createNestApplication<INestApplication<App>>();
    app.setGlobalPrefix('api/v1');
    await app.init();

    try {
      const agent = request.agent(app.getHttpServer());
      await agent
        .post('/api/v1/auth/session')
        .send({ profileId: 'picker' })
        .expect(201);
      const response = await agent.get('/api/v1/summary').expect(200);
      expect(readData(response.body)).toMatchObject({
        packedToday: expect.any(Number) as number,
      });
    } finally {
      await app.close();
    }
  });
});

describe('FulfillOps API Host header protection (FUL-R5 e2e)', () => {
  it('blocks evil.example with 421 HOST_NOT_ALLOWED on health and API routes and allows loopback', async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleFixture.createNestApplication<INestApplication<App>>({
      bodyParser: false,
    });
    configureFulfillOpsApp(app, {});
    await app.init();

    try {
      for (const host of ['127.0.0.1:5202', 'localhost:5212', '[::1]:5202']) {
        await request(app.getHttpServer())
          .get('/api/v1/health')
          .set('Host', host)
          .expect(200);
      }

      for (const route of ['/api/v1/health', '/api/v1/orders']) {
        const res = await request(app.getHttpServer())
          .get(route)
          .set('Host', 'evil.example')
          .expect(421);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toEqual({ code: 'HOST_NOT_ALLOWED' });
      }
    } finally {
      await app.close();
    }
  });

  it('allows validated FULFILLOPS_ALLOWED_HOSTS and fails startup on wildcards or malformed values', async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleFixture.createNestApplication<INestApplication<App>>({
      bodyParser: false,
    });
    configureFulfillOpsApp(app, {
      FULFILLOPS_ALLOWED_HOSTS: 'warehouse.local',
    });
    await app.init();

    try {
      await request(app.getHttpServer())
        .get('/api/v1/health')
        .set('Host', 'warehouse.local:5202')
        .expect(200);

      await request(app.getHttpServer())
        .get('/api/v1/health')
        .set('Host', 'evil.example')
        .expect(421);
    } finally {
      await app.close();
    }

    const badModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const badApp = badModule.createNestApplication<INestApplication<App>>({
      bodyParser: false,
    });
    try {
      expect(() =>
        configureFulfillOpsApp(badApp, { FULFILLOPS_ALLOWED_HOSTS: '*' }),
      ).toThrow('FULFILLOPS_ALLOWED_HOSTS');
    } finally {
      await badApp.close();
    }
  });
});
