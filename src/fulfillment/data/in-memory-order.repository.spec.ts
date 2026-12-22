import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { InMemoryOrderRepository } from './order.repository';

describe('InMemoryOrderRepository', () => {
  it('supports warehouse scoping, intake deduplication, and full workflow', () => {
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

    const fullIntake = repo.intakeOrder({
      id: 'FO-MEM-FULL',
      warehouseId: 'WH-09',
      businessId: 'biz-mem',
      sourceOrderRef: 'REF-MEM-FULL',
      orderNumber: 'FO-MEM-FULL',
      status: 'returned',
      priority: 'standard',
      channel: 'marketplace',
      zone: 'S-01',
      promisedAt: '2026-12-07T12:00:00.000Z',
      createdAt: '2026-12-06T12:00:00.000Z',
      items: [
        {
          sku: 'AUR-220',
          name: 'Studio headphones',
          location: 'S-01-01',
          orderedQuantity: 1,
          pickedQuantity: 1,
        },
      ],
      allocation: {
        reference: 'AL-MEM-FULL',
        allocatedAt: '2026-12-06T12:05:00.000Z',
      },
      package: {
        id: 'PKG-MEM-FULL',
        packedAt: '2026-12-06T12:10:00.000Z',
      },
      shipment: {
        carrier: 'ParcelPilot',
        trackingNumber: 'SIM-MEM-FULL',
        shippedAt: '2026-12-06T12:15:00.000Z',
      },
      returnInfo: {
        reason: 'damaged',
        createdAt: '2026-12-06T12:20:00.000Z',
      },
      events: [
        {
          event: 'fulfillment.returned',
          label: 'Returned',
          at: '2026-12-06T12:20:00.000Z',
          actorRole: 'warehouse_manager',
        },
      ],
    });
    expect(fullIntake.created).toBe(true);
    expect(fullIntake.order.returnInfo?.reason).toBe('damaged');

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
