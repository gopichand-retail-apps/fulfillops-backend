import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';
import {
  ALLOWED_ACTION_ROLES,
  buildActionFingerprint,
  planOrderTransition,
} from '../domain/action-rules';
import type {
  DemoRole,
  FulfillmentOrder,
  IntakeOrderInput,
  IntakeOrderResult,
  WarehouseInfo,
  WarehouseMembershipProfile,
  WorkflowResult,
  WorkflowSummary,
} from '../domain/order';
import type {
  ExecuteOrderActionCommand,
  OrderRepository,
  OrderSearch,
} from './order.repository';
import { openAndMigrateSqliteDatabase } from './sqlite-migrations';
import {
  findActiveProfileFromDb,
  findOrderByIdInDb,
  getWarehouseFromDb,
  hasActiveMembershipInDb,
  listActiveProfilesFromDb,
  queryOrdersFromDb,
  summarizeWarehouseInDb,
} from './sqlite-order-queries';
import {
  applyOrderUpdateInTx,
  insertOrderGraph,
  insertTransitionArtifactsInTx,
} from './sqlite-order-writers';

export class SqliteOrderRepository implements OrderRepository, OnModuleDestroy {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(
    dbFile: string,
    options?: { migrationsDir?: string; now?: () => number },
  ) {
    this.now = options?.now ?? Date.now;
    this.db = openAndMigrateSqliteDatabase(dbFile, {
      migrationsDir: options?.migrationsDir,
      now: this.now,
    });
  }

  onModuleDestroy(): void {
    this.close();
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }

  listActiveProfiles(): WarehouseMembershipProfile[] {
    return listActiveProfilesFromDb(this.db);
  }

  findActiveProfile(profileId: string): WarehouseMembershipProfile | undefined {
    return findActiveProfileFromDb(this.db, profileId);
  }

  getWarehouse(warehouseId: string): WarehouseInfo | undefined {
    return getWarehouseFromDb(this.db, warehouseId);
  }

  hasActiveMembership(
    memberId: string,
    warehouseId: string,
    role: DemoRole,
  ): boolean {
    return hasActiveMembershipInDb(this.db, memberId, warehouseId, role);
  }

  findAll(search: OrderSearch): FulfillmentOrder[] {
    return queryOrdersFromDb(this.db, search);
  }

  findById(
    orderId: string,
    warehouseId?: string,
  ): FulfillmentOrder | undefined {
    return findOrderByIdInDb(this.db, orderId, warehouseId);
  }

  save(order: FulfillmentOrder): FulfillmentOrder {
    const existing = this.findById(order.id, order.warehouseId);
    if (!existing) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }
    return existing;
  }

  summarizeWarehouse(
    warehouseId: string,
    nowMs: number,
    fallbackTimeZone: string,
  ): WorkflowSummary {
    return summarizeWarehouseInDb(
      this.db,
      warehouseId,
      nowMs,
      fallbackTimeZone,
    );
  }

  intakeOrder(input: IntakeOrderInput): IntakeOrderResult {
    return this.inTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id FROM work_orders
           WHERE business_id = ? AND warehouse_id = ? AND source_order_ref = ?`,
        )
        .get(input.businessId, input.warehouseId, input.sourceOrderRef) as
        { id: string } | undefined;

      if (existing) {
        const order = this.findById(existing.id, input.warehouseId);
        if (!order) {
          throw new Error('Existing work order vanished inside transaction.');
        }
        return { order, created: false };
      }

      insertOrderGraph(this.db, input);
      const order = this.findById(input.id, input.warehouseId);
      if (!order) {
        throw new Error('Inserted work order could not be loaded.');
      }
      return { order, created: true };
    });
  }

  executeAction(command: ExecuteOrderActionCommand): WorkflowResult {
    const {
      orderId,
      warehouseId,
      memberId,
      role,
      idempotencyKey,
      action,
      requestId,
    } = command;
    const fingerprint = buildActionFingerprint({
      warehouseId,
      memberId,
      orderId,
      role,
      action,
    });

    return this.inTransaction(() => {
      if (!this.hasActiveMembership(memberId, warehouseId, role)) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found.',
        });
      }

      const replay = this.lookupReplay(
        warehouseId,
        memberId,
        idempotencyKey,
        fingerprint,
      );
      if (replay) return replay;

      const order = this.findById(orderId, warehouseId);
      if (!order) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found.',
        });
      }
      if (order.version !== action.version) {
        throw new ConflictException({
          code: 'STALE_ORDER',
          message: 'This order changed. Refresh it before trying again.',
        });
      }
      if (!ALLOWED_ACTION_ROLES[action.action].includes(role)) {
        throw new ForbiddenException({
          code: 'ROLE_NOT_ALLOWED',
          message:
            'This action is not available for the selected warehouse role.',
        });
      }

      const nowIso = new Date(this.now()).toISOString();
      const plan = planOrderTransition(order, action, nowIso);
      applyOrderUpdateInTx(this.db, {
        orderId,
        warehouseId,
        expectedVersion: action.version,
        plan,
      });
      insertTransitionArtifactsInTx(this.db, {
        orderId,
        actionName: action.action,
        memberId,
        role,
        requestId,
        nowIso,
        plan,
      });

      const updatedOrder = this.findById(orderId, warehouseId);
      if (!updatedOrder) {
        throw new Error('Updated work order vanished inside transaction.');
      }
      const result: WorkflowResult = {
        order: updatedOrder,
        message: plan.message,
        replayed: false,
      };
      this.db
        .prepare(
          `INSERT INTO replay_results
           (warehouse_id, member_id, idempotency_key, fingerprint, result_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          warehouseId,
          memberId,
          idempotencyKey,
          fingerprint,
          JSON.stringify(result),
          nowIso,
        );
      return result;
    });
  }

  private lookupReplay(
    warehouseId: string,
    memberId: string,
    idempotencyKey: string,
    fingerprint: string,
  ): WorkflowResult | undefined {
    const row = this.db
      .prepare(
        `SELECT fingerprint, result_json AS resultJson
         FROM replay_results
         WHERE warehouse_id = ? AND member_id = ? AND idempotency_key = ?`,
      )
      .get(warehouseId, memberId, idempotencyKey) as
      { fingerprint: string; resultJson: string } | undefined;

    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Use a new idempotency key for a different action.',
      });
    }
    const parsed = JSON.parse(row.resultJson) as WorkflowResult;
    return { ...parsed, replayed: true };
  }

  private inTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      if (this.db.isTransaction) {
        this.db.exec('COMMIT;');
      }
      return result;
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK;');
      }
      throw error;
    }
  }
}
