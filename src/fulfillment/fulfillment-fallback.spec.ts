import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { OrderRepository } from './data/order.repository';
import { InMemoryOrderRepository } from './data/order.repository';
import type { FulfillmentOrder } from './domain/order';
import { FulfillmentService } from './fulfillment.service';

describe('FulfillmentService fallback repository transitions', () => {
  it('supports replay, conflict, role denial, and full workflow on minimal OrderRepository', () => {
    const template = new InMemoryOrderRepository().findById('FO-48291')!;
    const orders = new Map<string, FulfillmentOrder>();
    orders.set('FO-FALLBACK', {
      ...structuredClone(template),
      id: 'FO-FALLBACK',
      orderNumber: 'FO-FALLBACK',
      status: 'accepted',
      version: 1,
    });
    const repository: OrderRepository = {
      findAll: () => [],
      findById: (orderId) => {
        const order = orders.get(orderId);
        return order ? structuredClone(order) : undefined;
      },
      save: (order) => {
        const saved = structuredClone(order);
        orders.set(saved.id, saved);
        return structuredClone(saved);
      },
    };
    const service = new FulfillmentService(repository);
    const stdoutWrite = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);

    try {
      const alloc = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'warehouse_manager',
        idempotencyKey: 'fallback-alloc-01',
        action: { action: 'allocate', version: 1 },
        requestId: 'fallback-req',
      });
      expect(alloc.order.status).toBe('allocated');

      const replayed = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'warehouse_manager',
        idempotencyKey: 'fallback-alloc-01',
        action: { action: 'allocate', version: 1 },
        requestId: 'fallback-req',
      });
      expect(replayed.replayed).toBe(true);

      expect(() =>
        service.performAction({
          orderId: 'FO-FALLBACK',
          role: 'warehouse_manager',
          idempotencyKey: 'fallback-alloc-01',
          action: { action: 'pack', version: 1 },
          requestId: 'fallback-req',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        service.performAction({
          orderId: 'FO-FALLBACK',
          role: 'warehouse_manager',
          idempotencyKey: 'fallback-stale-01',
          action: { action: 'allocate', version: 99 },
          requestId: 'fallback-req',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        service.performAction({
          orderId: 'FO-FALLBACK',
          role: 'picker',
          idempotencyKey: 'fallback-role-01',
          action: { action: 'allocate', version: 2 },
          requestId: 'fallback-req',
        }),
      ).toThrow(ForbiddenException);

      const picked = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'picker',
        idempotencyKey: 'fallback-pick-01',
        action: { action: 'pick', sku: 'AUR-220', quantity: 2, version: 2 },
        requestId: 'fallback-req',
      });
      const picked2 = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'picker',
        idempotencyKey: 'fallback-pick-02',
        action: { action: 'pick', sku: 'CAB-118', quantity: 1, version: 3 },
        requestId: 'fallback-req',
      });
      const packed = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'packer',
        idempotencyKey: 'fallback-pack-01',
        action: { action: 'pack', version: picked2.order.version },
        requestId: 'fallback-req',
      });
      const shipped = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'packer',
        idempotencyKey: 'fallback-ship-01',
        action: { action: 'ship', version: packed.order.version },
        requestId: 'fallback-req',
      });
      const returned = service.performAction({
        orderId: 'FO-FALLBACK',
        role: 'warehouse_manager',
        idempotencyKey: 'fallback-return-01',
        action: {
          action: 'return',
          reason: 'damaged',
          version: shipped.order.version,
        },
        requestId: 'fallback-req',
      });
      expect(picked.order.status).toBe('picking');
      expect(returned.order.status).toBe('returned');
    } finally {
      stdoutWrite.mockRestore();
    }
  });
});
