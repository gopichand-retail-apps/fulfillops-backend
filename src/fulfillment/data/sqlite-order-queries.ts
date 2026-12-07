import type { DatabaseSync } from 'node:sqlite';
import type {
  DemoRole,
  FulfillmentOrder,
  WarehouseInfo,
  WarehouseMembershipProfile,
  WorkflowSummary,
} from '../domain/order';
import { warehouseDayKey } from '../domain/warehouse-day';
import type { OrderSearch } from './order.repository';
import { hydrateOrders } from './sqlite-order-hydration';
import type { OrderRow } from './sqlite-order-hydration';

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

export function listActiveProfilesFromDb(
  db: DatabaseSync,
): WarehouseMembershipProfile[] {
  return db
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

export function findActiveProfileFromDb(
  db: DatabaseSync,
  profileId: string,
): WarehouseMembershipProfile | undefined {
  return db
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

export function getWarehouseFromDb(
  db: DatabaseSync,
  warehouseId: string,
): WarehouseInfo | undefined {
  return db
    .prepare(
      'SELECT id, name, time_zone AS timeZone FROM warehouses WHERE id = ?',
    )
    .get(warehouseId) as WarehouseInfo | undefined;
}

export function hasActiveMembershipInDb(
  db: DatabaseSync,
  memberId: string,
  warehouseId: string,
  role: DemoRole,
): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS active FROM warehouse_memberships
       WHERE member_id = ? AND warehouse_id = ? AND role = ? AND revoked_at IS NULL
       LIMIT 1`,
    )
    .get(memberId, warehouseId, role) as { active: number } | undefined;
  return row !== undefined;
}

export function queryOrdersFromDb(
  db: DatabaseSync,
  search: OrderSearch,
): FulfillmentOrder[] {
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

  const rows = db
    .prepare(
      `SELECT wo.id, wo.warehouse_id, wo.business_id, wo.source_order_ref,
              wo.order_number, wo.status, wo.priority, wo.channel, wo.zone,
              wo.promised_at, wo.created_at, wo.version
       FROM work_orders wo
       WHERE ${clauses.join(' AND ')}
       ORDER BY wo.promised_at ASC ${limitSql}`,
    )
    .all(...params) as OrderRow[];

  return hydrateOrders(db, rows);
}

export function findOrderByIdInDb(
  db: DatabaseSync,
  orderId: string,
  warehouseId?: string,
): FulfillmentOrder | undefined {
  const baseSql = `SELECT id, warehouse_id, business_id, source_order_ref,
    order_number, status, priority, channel, zone, promised_at, created_at, version
    FROM work_orders`;
  const row = warehouseId
    ? (db
        .prepare(`${baseSql} WHERE id = ? AND warehouse_id = ?`)
        .get(orderId, warehouseId) as OrderRow | undefined)
    : (db.prepare(`${baseSql} WHERE id = ?`).get(orderId) as
        OrderRow | undefined);

  if (!row) return undefined;
  return hydrateOrders(db, [row])[0];
}

export function summarizeWarehouseInDb(
  db: DatabaseSync,
  warehouseId: string,
  nowMs: number,
  fallbackTimeZone: string,
): WorkflowSummary {
  const timeZone =
    getWarehouseFromDb(db, warehouseId)?.timeZone ?? fallbackTimeZone;
  const atRiskCutoff = new Date(nowMs + 60 * 60_000).toISOString();
  const counts = db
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
  const packageRows = db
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
