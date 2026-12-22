import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { SqliteOrderRepository } from './sqlite-order.repository';
import { seedSyntheticDatabase } from './sqlite-seed';

import {
  createSyntheticMemberships,
  createSyntheticWarehouses,
} from './synthetic-profiles';

describe('SQLite warehouse workflow and error transitions', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fulfillops-wf-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('seeds synthetically once and supports full workflow, filters, and replay', () => {
    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'workflow.db');
    expect(createSyntheticWarehouses()).toHaveLength(2);
    expect(createSyntheticMemberships()).toHaveLength(6);
    const firstSeed = seedSyntheticDatabase(dbFile);
    const secondSeed = seedSyntheticDatabase(dbFile, {
      defaultTimeZone: 'America/New_York',
    });

    expect(firstSeed.ordersCreated).toBe(10);
    expect(secondSeed.ordersCreated).toBe(0);
    expect(secondSeed.ordersExisting).toBe(10);

    let workflowNowMs = Date.now();
    const repo = new SqliteOrderRepository(dbFile, {
      now: () => workflowNowMs,
    });
    try {
      expect(repo.listActiveProfiles()).toHaveLength(6);
      expect(repo.findActiveProfile('wh09-picker')?.warehouseId).toBe('WH-09');
      expect(repo.findActiveProfile('missing')).toBeUndefined();
      expect(repo.getWarehouse('WH-04')?.timeZone).toBe('UTC');
      expect(repo.hasActiveMembership('picker', 'WH-04', 'picker')).toBe(true);
      expect(repo.hasActiveMembership('picker', 'WH-09', 'picker')).toBe(false);
      expect(
        repo.findAll({ warehouseId: 'WH-04', status: 'all' }),
      ).toHaveLength(8);
      expect(
        repo.findAll({
          warehouseId: 'WH-04',
          status: 'accepted',
          query: 'kettle',
          limit: 5,
        }),
      ).toHaveLength(1);
      expect(repo.findAll({ warehouseId: 'WH-09' })).toHaveLength(2);
      expect(repo.findById('FO-48291', 'WH-09')).toBeUndefined();
      expect(repo.findById('FO-48291')?.id).toBe('FO-48291');
      expect(() =>
        repo.save({
          ...repo.findById('FO-48291', 'WH-04')!,
          id: 'FO-MISSING',
        }),
      ).toThrow(NotFoundException);
      expect(repo.save(repo.findById('FO-48291', 'WH-04')!).id).toBe(
        'FO-48291',
      );

      workflowNowMs = Date.parse(
        repo.findById('FO-48214', 'WH-04')!.package!.packedAt,
      );
      let order = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'sql-wf-alloc-01',
        action: { action: 'allocate', version: 1 },
        requestId: 'req-sql-1',
      }).order;
      expect(order.status).toBe('allocated');

      const replayed = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'sql-wf-alloc-01',
        action: { action: 'allocate', version: 1 },
        requestId: 'req-sql-1b',
      });
      expect(replayed.replayed).toBe(true);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48291',
          warehouseId: 'WH-04',
          memberId: 'warehouse_manager',
          role: 'warehouse_manager',
          idempotencyKey: 'sql-wf-alloc-01',
          action: { action: 'pack', version: 1 },
          requestId: 'req-sql-1c',
        }),
      ).toThrow(ConflictException);

      order = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'picker',
        role: 'picker',
        idempotencyKey: 'sql-wf-pick-1',
        action: { action: 'pick', sku: 'AUR-220', quantity: 2, version: 2 },
        requestId: 'req-sql-2',
      }).order;
      order = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'picker',
        role: 'picker',
        idempotencyKey: 'sql-wf-pick-2',
        action: { action: 'pick', sku: 'CAB-118', quantity: 1, version: 3 },
        requestId: 'req-sql-3',
      }).order;
      order = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'packer',
        role: 'packer',
        idempotencyKey: 'sql-wf-pack-1',
        action: { action: 'pack', version: 4 },
        requestId: 'req-sql-4',
      }).order;
      order = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'packer',
        role: 'packer',
        idempotencyKey: 'sql-wf-ship-1',
        action: { action: 'ship', version: 5 },
        requestId: 'req-sql-5',
      }).order;
      order = repo.executeAction({
        orderId: 'FO-48291',
        warehouseId: 'WH-04',
        memberId: 'warehouse_manager',
        role: 'warehouse_manager',
        idempotencyKey: 'sql-wf-ret-1',
        action: { action: 'return', reason: 'damaged', version: 6 },
        requestId: 'req-sql-6',
      }).order;
      expect(order.status).toBe('returned');

      const summary = repo.summarizeWarehouse('WH-04', workflowNowMs, 'UTC');
      expect(summary.packedToday).toBeGreaterThanOrEqual(2);
      expect(repo.findAll({})).toHaveLength(8);
    } finally {
      repo.close();
    }
  });

  it('rejects invalid transitions, roles, stale versions, and cross-warehouse access', () => {
    const tempDir = makeTempDir();
    const dbFile = join(tempDir, 'errors.db');
    seedSyntheticDatabase(dbFile);
    const repo = new SqliteOrderRepository(dbFile);

    try {
      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: 'err-role-denied',
          action: { action: 'allocate', version: 1 },
          requestId: 'req-err-1',
        }),
      ).toThrow(ForbiddenException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: 'err-stale-ver',
          action: { action: 'pick', sku: 'LMP-406', quantity: 1, version: 99 },
          requestId: 'req-err-2',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-90101',
          warehouseId: 'WH-04',
          memberId: 'warehouse_manager',
          role: 'warehouse_manager',
          idempotencyKey: 'err-wrong-wh',
          action: { action: 'allocate', version: 1 },
          requestId: 'req-err-3',
        }),
      ).toThrow(NotFoundException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'warehouse_manager',
          role: 'warehouse_manager',
          idempotencyKey: 'err-alloc-twice',
          action: { action: 'allocate', version: 1 },
          requestId: 'req-err-4',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48291',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: 'err-pick-unallocated',
          action: { action: 'pick', sku: 'AUR-220', quantity: 1, version: 1 },
          requestId: 'req-err-5',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: 'err-missing-sku',
          action: {
            action: 'pick',
            sku: 'NO-SUCH-SKU',
            quantity: 1,
            version: 1,
          },
          requestId: 'req-err-6',
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: 'err-missing-qty',
          action: { action: 'pick', version: 1 },
          requestId: 'req-err-7',
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'picker',
          role: 'picker',
          idempotencyKey: 'err-overpick',
          action: { action: 'pick', sku: 'LMP-406', quantity: 2, version: 1 },
          requestId: 'req-err-8',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'packer',
          role: 'packer',
          idempotencyKey: 'err-pack-early',
          action: { action: 'pack', version: 1 },
          requestId: 'req-err-9',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'packer',
          role: 'packer',
          idempotencyKey: 'err-ship-early',
          action: { action: 'ship', version: 1 },
          requestId: 'req-err-10',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48277',
          warehouseId: 'WH-04',
          memberId: 'warehouse_manager',
          role: 'warehouse_manager',
          idempotencyKey: 'err-return-early',
          action: { action: 'return', reason: 'damaged', version: 1 },
          requestId: 'req-err-11',
        }),
      ).toThrow(ConflictException);

      expect(() =>
        repo.executeAction({
          orderId: 'FO-48198',
          warehouseId: 'WH-04',
          memberId: 'warehouse_manager',
          role: 'warehouse_manager',
          idempotencyKey: 'err-ret-missing-reason',
          action: { action: 'return', version: 1 },
          requestId: 'req-err-12',
        }),
      ).toThrow(BadRequestException);

      repo.intakeOrder({
        id: 'FO-FULL-GRAPH',
        warehouseId: 'WH-09',
        businessId: 'biz-full',
        sourceOrderRef: 'FULL-1',
        orderNumber: 'FO-FULL-GRAPH',
        status: 'returned',
        priority: 'high',
        channel: 'marketplace',
        zone: 'S-05',
        promisedAt: '2026-12-07T12:00:00.000Z',
        createdAt: '2026-12-06T12:00:00.000Z',
        items: [
          {
            sku: 'AUR-220',
            name: 'Studio headphones',
            location: 'S-05-01',
            orderedQuantity: 1,
            pickedQuantity: 1,
          },
        ],
        allocation: {
          reference: 'AL-FULL',
          allocatedAt: '2026-12-06T12:05:00.000Z',
        },
        package: {
          id: 'PKG-FULL-01',
          packedAt: '2026-12-06T12:10:00.000Z',
        },
        shipment: {
          carrier: 'ParcelPilot',
          trackingNumber: 'SIM-FULL-01',
          shippedAt: '2026-12-06T12:15:00.000Z',
        },
        returnInfo: {
          reason: 'damaged',
          createdAt: '2026-12-06T12:20:00.000Z',
        },
      });
      const full = repo.findById('FO-FULL-GRAPH', 'WH-09');
      expect(full?.returnInfo?.reason).toBe('damaged');
      expect(full?.shipment?.trackingNumber).toBe('SIM-FULL-01');

      const dbPathForRevoke = dbFile;
      repo.close();
      const raw = new DatabaseSync(dbPathForRevoke);
      try {
        raw.exec(
          "UPDATE warehouse_memberships SET revoked_at = '2026-12-06T12:30:00.000Z' WHERE member_id = 'picker'",
        );
      } finally {
        raw.close();
      }
      const afterRevoke = new SqliteOrderRepository(dbPathForRevoke);
      try {
        expect(
          afterRevoke.hasActiveMembership('picker', 'WH-04', 'picker'),
        ).toBe(false);
        expect(() =>
          afterRevoke.executeAction({
            orderId: 'FO-48277',
            warehouseId: 'WH-04',
            memberId: 'picker',
            role: 'picker',
            idempotencyKey: 'err-revoked-member-sql',
            action: { action: 'pick', sku: 'LMP-406', quantity: 1, version: 1 },
            requestId: 'req-err-13',
          }),
        ).toThrow(NotFoundException);
      } finally {
        afterRevoke.close();
      }
    } finally {
      repo.close();
    }
  });
});
