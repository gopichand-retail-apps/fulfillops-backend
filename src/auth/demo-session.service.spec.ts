import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InMemoryOrderRepository } from '../fulfillment/data/order.repository';
import {
  DEMO_SESSION_COOKIE,
  MAX_DEMO_SESSIONS,
  DemoSessionService,
} from './demo-session.service';

describe('DemoSessionService', () => {
  let service: DemoSessionService;

  beforeEach(() => {
    service = new DemoSessionService();
  });

  afterEach(() => {
    process.env.NODE_ENV = 'test';
    jest.restoreAllMocks();
  });

  it('lists role profiles across both warehouses without exposing credentials', () => {
    expect(service.listProfiles()).toEqual([
      {
        id: 'picker',
        role: 'picker',
        warehouseId: 'WH-04',
        warehouseName: 'North DC',
        timeZone: 'UTC',
      },
      {
        id: 'packer',
        role: 'packer',
        warehouseId: 'WH-04',
        warehouseName: 'North DC',
        timeZone: 'UTC',
      },
      {
        id: 'warehouse_manager',
        role: 'warehouse_manager',
        warehouseId: 'WH-04',
        warehouseName: 'North DC',
        timeZone: 'UTC',
      },
      {
        id: 'wh09-picker',
        role: 'picker',
        warehouseId: 'WH-09',
        warehouseName: 'South DC',
        timeZone: 'America/New_York',
      },
      {
        id: 'wh09-packer',
        role: 'packer',
        warehouseId: 'WH-09',
        warehouseName: 'South DC',
        timeZone: 'America/New_York',
      },
      {
        id: 'wh09-warehouse_manager',
        role: 'warehouse_manager',
        warehouseId: 'WH-09',
        warehouseName: 'South DC',
        timeZone: 'America/New_York',
      },
    ]);
  });

  it('stores only a token hash and resolves its server-owned role and warehouse', () => {
    const session = service.createSession('warehouse_manager');

    expect(session.token).toMatch(/^[a-f0-9]{64}$/);
    expect(session.profile).toEqual({
      id: 'warehouse_manager',
      role: 'warehouse_manager',
      warehouseId: 'WH-04',
      warehouseName: 'North DC',
      timeZone: 'UTC',
    });
    expect(
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${session.token}`),
    ).toBe('warehouse_manager');
    expect(
      service.sessionForRequest(`${DEMO_SESSION_COOKIE}=${session.token}`),
    ).toEqual({
      memberId: 'warehouse_manager',
      warehouseId: 'WH-04',
      role: 'warehouse_manager',
    });
    expect(() =>
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${'a'.repeat(64)}`),
    ).toThrow(UnauthorizedException);
  });

  it('rejects unknown profiles and missing or malformed sessions', () => {
    expect(() => service.createSession('administrator')).toThrow(
      UnauthorizedException,
    );
    expect(() => service.roleForSession()).toThrow(UnauthorizedException);
    expect(() =>
      service.roleForSession(`${DEMO_SESSION_COOKIE}=invalid`),
    ).toThrow(UnauthorizedException);
  });

  it('expires sessions and replaces a prior profile session', () => {
    const first = service.createSession('picker');
    const firstCookie = `${DEMO_SESSION_COOKIE}=${first.token}`;
    const second = service.createSession('packer', firstCookie);

    expect(() => service.roleForSession(firstCookie)).toThrow(
      UnauthorizedException,
    );
    expect(
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${second.token}`),
    ).toBe('packer');

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 9 * 60 * 60 * 1000);
    expect(() =>
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${second.token}`),
    ).toThrow(UnauthorizedException);
  });

  it('removes expired entries when issuing a fresh session', () => {
    const previous = service.createSession('picker');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 9 * 60 * 60 * 1000);
    const current = service.createSession('packer');

    expect(() =>
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${previous.token}`),
    ).toThrow(UnauthorizedException);
    expect(
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${current.token}`),
    ).toBe('packer');
  });

  it('caps process-local sessions and evicts the oldest entry', () => {
    const tokens: string[] = [];
    for (let index = 0; index <= MAX_DEMO_SESSIONS; index += 1) {
      tokens.push(service.createSession('picker').token);
    }

    expect(() =>
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${tokens[0]}`),
    ).toThrow(UnauthorizedException);
    const currentToken = tokens[tokens.length - 1];
    if (!currentToken) throw new Error('Expected the newest session token.');
    expect(
      service.roleForSession(`${DEMO_SESSION_COOKIE}=${currentToken}`),
    ).toBe('picker');
  });

  it('ignores logout when no session cookie exists', () => {
    expect(() => service.revoke()).not.toThrow();
  });

  it('disables local profile selection in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => service.listProfiles()).toThrow(NotFoundException);
    expect(() => service.createSession('picker')).toThrow(NotFoundException);
  });

  it('reads active profiles from a supplied OrderRepository', () => {
    const repo = new InMemoryOrderRepository();
    repo.revokeMembership('picker', 'WH-04');
    const repoService = new DemoSessionService(repo);
    expect(repoService.listProfiles()).toHaveLength(5);
    expect(() => repoService.createSession('picker')).toThrow(
      UnauthorizedException,
    );
    const south = repoService.createSession('wh09-picker');
    expect(south.profile.warehouseId).toBe('WH-09');
  });
});
