import type { DatabaseSync } from 'node:sqlite';
import type {
  DemoRole,
  FulfillmentOrder,
  OrderEvent,
  OrderItem,
  OrderStatus,
  PackageInfo,
  ReturnInfo,
  ShipmentInfo,
} from '../domain/order';

export type OrderRow = {
  id: string;
  warehouse_id: string;
  business_id: string;
  source_order_ref: string;
  order_number: string;
  status: OrderStatus;
  priority: FulfillmentOrder['priority'];
  channel: FulfillmentOrder['channel'];
  zone: string;
  promised_at: string;
  created_at: string;
  version: number;
};

type ItemRow = {
  order_id: string;
  sku: string;
  name: string;
  location: string;
  ordered_quantity: number;
  picked_quantity: number;
};

type AllocationRow = {
  order_id: string;
  reference: string;
  allocated_at: string;
};

type PackageRow = {
  id: string;
  order_id: string;
  packed_at: string;
};

type ShipmentRow = {
  order_id: string;
  carrier: 'ParcelPilot';
  tracking_number: string;
  shipped_at: string;
};

type ReturnRow = {
  order_id: string;
  reason: ReturnInfo['reason'];
  created_at: string;
};

type EventRow = {
  order_id: string;
  event: string;
  label: string;
  at: string;
  actor_role: DemoRole | 'system';
};

function groupByOrderId<T extends { order_id: string }>(
  rows: T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const existing = grouped.get(row.order_id);
    if (existing) existing.push(row);
    else grouped.set(row.order_id, [row]);
  }
  return grouped;
}

function indexByOrderId<T extends { order_id: string }>(
  rows: T[],
): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const row of rows) {
    indexed.set(row.order_id, row);
  }
  return indexed;
}

function mapItem(row: ItemRow): OrderItem {
  return {
    sku: row.sku,
    name: row.name,
    location: row.location,
    orderedQuantity: row.ordered_quantity,
    pickedQuantity: row.picked_quantity,
  };
}

function mapEvent(row: EventRow): OrderEvent {
  return {
    event: row.event,
    label: row.label,
    at: row.at,
    actorRole: row.actor_role,
  };
}

function mapPackage(row: PackageRow | undefined): PackageInfo | null {
  return row ? { id: row.id, packedAt: row.packed_at } : null;
}

function mapShipment(row: ShipmentRow | undefined): ShipmentInfo | null {
  return row
    ? {
        carrier: row.carrier,
        trackingNumber: row.tracking_number,
        shippedAt: row.shipped_at,
      }
    : null;
}

function mapReturn(row: ReturnRow | undefined): ReturnInfo | null {
  return row ? { reason: row.reason, createdAt: row.created_at } : null;
}

function hydrateChunk(
  db: DatabaseSync,
  orderRows: OrderRow[],
): FulfillmentOrder[] {
  const orderIds = orderRows.map((row) => row.id);
  const placeholders = orderIds.map(() => '?').join(', ');

  const itemRows = db
    .prepare(
      `SELECT order_id, sku, name, location, ordered_quantity, picked_quantity
       FROM work_lines WHERE order_id IN (${placeholders}) ORDER BY rowid ASC`,
    )
    .all(...orderIds) as ItemRow[];

  const allocationRows = db
    .prepare(
      `SELECT order_id, reference, allocated_at
       FROM allocations WHERE order_id IN (${placeholders})`,
    )
    .all(...orderIds) as AllocationRow[];

  const packageRows = db
    .prepare(
      `SELECT id, order_id, packed_at
       FROM packages WHERE order_id IN (${placeholders})`,
    )
    .all(...orderIds) as PackageRow[];

  const shipmentRows = db
    .prepare(
      `SELECT order_id, carrier, tracking_number, shipped_at
       FROM shipments WHERE order_id IN (${placeholders})`,
    )
    .all(...orderIds) as ShipmentRow[];

  const returnRows = db
    .prepare(
      `SELECT order_id, reason, created_at
       FROM returns WHERE order_id IN (${placeholders})`,
    )
    .all(...orderIds) as ReturnRow[];

  const eventRows = db
    .prepare(
      `SELECT order_id, event, label, at, actor_role
       FROM work_events WHERE order_id IN (${placeholders}) ORDER BY id DESC`,
    )
    .all(...orderIds) as EventRow[];

  const itemsByOrder = groupByOrderId(itemRows);
  const allocationsByOrder = indexByOrderId(allocationRows);
  const packagesByOrder = indexByOrderId(packageRows);
  const shipmentsByOrder = indexByOrderId(shipmentRows);
  const returnsByOrder = indexByOrderId(returnRows);
  const eventsByOrder = groupByOrderId(eventRows);

  return orderRows.map((row) => {
    const allocation = allocationsByOrder.get(row.id);
    return {
      id: row.id,
      warehouseId: row.warehouse_id,
      businessId: row.business_id,
      sourceOrderRef: row.source_order_ref,
      orderNumber: row.order_number,
      status: row.status,
      priority: row.priority,
      channel: row.channel,
      zone: row.zone,
      promisedAt: row.promised_at,
      createdAt: row.created_at,
      items: (itemsByOrder.get(row.id) ?? []).map(mapItem),
      allocation: allocation
        ? {
            reference: allocation.reference,
            allocatedAt: allocation.allocated_at,
          }
        : null,
      package: mapPackage(packagesByOrder.get(row.id)),
      shipment: mapShipment(shipmentsByOrder.get(row.id)),
      returnInfo: mapReturn(returnsByOrder.get(row.id)),
      events: (eventsByOrder.get(row.id) ?? []).map(mapEvent),
      version: row.version,
    };
  });
}

export function hydrateOrders(
  db: DatabaseSync,
  orderRows: OrderRow[],
): FulfillmentOrder[] {
  if (orderRows.length === 0) return [];
  const results: FulfillmentOrder[] = [];
  const chunkSize = 200;
  for (let offset = 0; offset < orderRows.length; offset += chunkSize) {
    results.push(
      ...hydrateChunk(db, orderRows.slice(offset, offset + chunkSize)),
    );
  }
  return results;
}
