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
import { warehouseDayKey } from '../domain/warehouse-day';
import type {
  ExecuteOrderActionCommand,
  OrderRepository,
  OrderSearch,
} from './order.repository';
import { openAndMigrateSqliteDatabase } from './sqlite-migrations';
import { hydrateOrders } from './sqlite-order-hydration';
import type { OrderRow } from './sqlite-order-hydration';
import {
  applyOrderUpdateInTx,
  insertOrderGraph,
  insertTransitionArtifactsInTx,
} from './sqlite-order-writers';

type ProfileRow = {
  id: string;
  memberId: string;
  role: DemoRole;
  warehouseId: string;
  warehouseName: string;
  timeZone: string;
  displayName: string;
};

type SummaryAggregateRow = {
  openOrders: number | null;
  readyToPick: number | null;
  slaAtRisk: number | null;
};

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
    return this.db
      .prepare(
        `SELECT wm.member_id AS id, wm.member_id AS memberId, wm.role AS role,
                wm.warehouse_id AS warehouseId, w.name AS warehouseName,
                w.time_zone AS timeZone, m.display_name AS displayName
         FROM warehouse_memberships wm
         JOIN members m ON m.id = wm.member_id
         JOIN warehouses w ON w.id = wm.warehouse_id
         WHERE wm.revoked_at IS NULL
         ORDER BY CASE wm.warehouse_id WHEN 'WH-04' THEN 0 ELSE 1 END,
                  wm.warehouse_id ASC,
                  CASE wm.role WHEN 'picker' THEN 0 WHEN 'packer' THEN 1 ELSE 2 END`,
      )
      .all() as ProfileRow[];
  }

  findActiveProfile(profileId: string): WarehouseMembershipProfile | undefined {
    return this.db
      .prepare(
        `SELECT wm.member_id AS id, wm.member_id AS memberId, wm.role AS role,
                wm.warehouse_id AS warehouseId, w.name AS warehouseName,
                w.time_zone AS timeZone, m.display_name AS displayName
         FROM warehouse_memberships wm
         JOIN members m ON m.id = wm.member_id
         JOIN warehouses w ON w.id = wm.warehouse_id
         WHERE wm.member_id = ? AND wm.revoked_at IS NULL
         LIMIT 1`,
      )
      .get(profileId) as ProfileRow | undefined;
  }

  getWarehouse(warehouseId: string): WarehouseInfo | undefined {
    return this.db
      .prepare(
        'SELECT id, name, time_zone AS timeZone FROM warehouses WHERE id = ?',
      )
      .get(warehouseId) as WarehouseInfo | undefined;
  }

  hasActiveMembership(
    memberId: string,
    warehouseId: string,
    role: DemoRole,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS active FROM warehouse_memberships
         WHERE member_id = ? AND warehouse_id = ? AND role = ? AND revoked_at IS NULL
         LIMIT 1`,
      )
      .get(memberId, warehouseId, role) as { active: number } | undefined;
    return row !== undefined;
  }

  findAll(search: OrderSearch): FulfillmentOrder[] {
    const warehouseId = search.warehouseId ?? 'WH-04';
    const clauses: string[] = ['wo.warehouse_id = ?'];
    const params: Array<string | number> = [warehouseId];

    if (search.status && search.status !== 'all') {
      clauses.push('wo.status = ?');
      params.push(search.status);
    }

    const normalizedQuery = search.query?.trim().toLowerCase();
    if (normalizedQuery) {
      const pattern = `%${normalizedQuery}%`;
      clauses.push(
        `(lower(wo.order_number) LIKE ? OR lower(wo.channel) LIKE ? OR lower(wo.zone) LIKE ?
          OR EXISTS (
            SELECT 1 FROM work_lines wl
            WHERE wl.order_id = wo.id AND (lower(wl.sku) LIKE ? OR lower(wl.name) LIKE ?)
          ))`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const limitSql = search.limit !== undefined ? 'LIMIT ?' : '';
    if (search.limit !== undefined) {
      params.push(search.limit);
    }

    const rows = this.db
      .prepare(
        `SELECT wo.id, wo.warehouse_id, wo.business_id, wo.source_order_ref,
                wo.order_number, wo.status, wo.priority, wo.channel, wo.zone,
                wo.promised_at, wo.created_at, wo.version
         FROM work_orders wo
         WHERE ${clauses.join(' AND ')}
         ORDER BY wo.promised_at ASC ${limitSql}`,
      )
      .all(...params) as OrderRow[];

    return hydrateOrders(this.db, rows);
  }

  findById(
    orderId: string,
    warehouseId?: string,
  ): FulfillmentOrder | undefined {
    const baseSql = `SELECT id, warehouse_id, business_id, source_order_ref,
      order_number, status, priority, channel, zone, promised_at, created_at, version
      FROM work_orders`;
    const row = warehouseId
      ? (this.db
          .prepare(`${baseSql} WHERE id = ? AND warehouse_id = ?`)
          .get(orderId, warehouseId) as OrderRow | undefined)
      : (this.db.prepare(`${baseSql} WHERE id = ?`).get(orderId) as
          OrderRow | undefined);

    if (!row) return undefined;
    return hydrateOrders(this.db, [row])[0];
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
    const timeZone =
      this.getWarehouse(warehouseId)?.timeZone ?? fallbackTimeZone;
    const atRiskCutoff = new Date(nowMs + 60 * 60_000).toISOString();
    const counts = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status IN
             ('accepted','allocated','picking','picked','packed') THEN 1 ELSE 0 END), 0) AS openOrders,
           COALESCE(SUM(CASE WHEN status IN ('allocated','picking') THEN 1 ELSE 0 END), 0) AS readyToPick,
           COALESCE(SUM(CASE WHEN status IN
             ('accepted','allocated','picking','picked','packed')
             AND promised_at <= ? THEN 1 ELSE 0 END), 0) AS slaAtRisk
         FROM work_orders
         WHERE warehouse_id = ?`,
      )
      .get(atRiskCutoff, warehouseId) as SummaryAggregateRow;

    const windowStart = new Date(nowMs - 36 * 60 * 60_000).toISOString();
    const windowEnd = new Date(nowMs + 36 * 60 * 60_000).toISOString();
    const today = warehouseDayKey(nowMs, timeZone);
    const packageRows = this.db
      .prepare(
        `SELECT DISTINCT p.id AS packageId, p.packed_at AS packedAt
         FROM packages p
         JOIN work_orders wo ON wo.id = p.order_id
         WHERE wo.warehouse_id = ? AND p.packed_at >= ? AND p.packed_at <= ?`,
      )
      .all(warehouseId, windowStart, windowEnd) as Array<{
      packageId: string;
      packedAt: string;
    }>;

    const packedIds = new Set<string>();
    for (const row of packageRows) {
      if (warehouseDayKey(row.packedAt, timeZone) === today) {
        packedIds.add(row.packageId);
      }
    }

    return {
      openOrders: counts.openOrders ?? 0,
      readyToPick: counts.readyToPick ?? 0,
      packedToday: packedIds.size,
      slaAtRisk: counts.slaAtRisk ?? 0,
    };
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
