import { ConflictException } from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';
import type { ActionTransitionPlan } from '../domain/action-rules';
import type { DemoRole, IntakeOrderInput } from '../domain/order';

export function insertOrderGraph(
  db: DatabaseSync,
  input: IntakeOrderInput,
): void {
  const status = input.status ?? 'accepted';
  db.prepare(
    `INSERT INTO work_orders
     (id, warehouse_id, business_id, source_order_ref, order_number, status,
      priority, channel, zone, promised_at, created_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    input.id,
    input.warehouseId,
    input.businessId,
    input.sourceOrderRef,
    input.orderNumber,
    status,
    input.priority,
    input.channel,
    input.zone,
    input.promisedAt,
    input.createdAt,
  );

  const insertLine = db.prepare(
    `INSERT INTO work_lines
     (order_id, sku, name, location, ordered_quantity, picked_quantity)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const item of input.items) {
    insertLine.run(
      input.id,
      item.sku,
      item.name,
      item.location,
      item.orderedQuantity,
      item.pickedQuantity ?? 0,
    );
  }

  if (input.allocation) {
    db.prepare(
      'INSERT INTO allocations (order_id, reference, allocated_at) VALUES (?, ?, ?)',
    ).run(input.id, input.allocation.reference, input.allocation.allocatedAt);
  }
  if (input.package) {
    db.prepare(
      'INSERT INTO packages (id, order_id, packed_at) VALUES (?, ?, ?)',
    ).run(input.package.id, input.id, input.package.packedAt);
  }
  if (input.shipment) {
    db.prepare(
      'INSERT INTO shipments (order_id, carrier, tracking_number, shipped_at) VALUES (?, ?, ?, ?)',
    ).run(
      input.id,
      input.shipment.carrier,
      input.shipment.trackingNumber,
      input.shipment.shippedAt,
    );
  }
  if (input.returnInfo) {
    db.prepare(
      'INSERT INTO returns (order_id, reason, created_at) VALUES (?, ?, ?)',
    ).run(input.id, input.returnInfo.reason, input.returnInfo.createdAt);
  }

  const events = input.events ?? [
    {
      event: `fulfillment.${status}`,
      label: 'Order accepted',
      at: input.createdAt,
      actorRole: 'system' as const,
      actorMemberId: null,
      requestId: input.requestId ?? 'intake',
    },
  ];
  const insertEvent = db.prepare(
    `INSERT INTO work_events
     (order_id, event, label, actor_member_id, actor_role, request_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const event of events) {
    insertEvent.run(
      input.id,
      event.event,
      event.label,
      event.actorMemberId ?? null,
      event.actorRole,
      event.requestId ?? input.requestId ?? 'intake',
      event.at,
    );
  }
}

export function applyOrderUpdateInTx(
  db: DatabaseSync,
  input: {
    orderId: string;
    warehouseId: string;
    expectedVersion: number;
    plan: ActionTransitionPlan;
  },
): void {
  const { orderId, warehouseId, expectedVersion, plan } = input;
  const orderUpdate = db
    .prepare(
      `UPDATE work_orders
       SET status = ?, version = version + 1
       WHERE id = ? AND warehouse_id = ? AND version = ?`,
    )
    .run(plan.nextStatus, orderId, warehouseId, expectedVersion);

  if (orderUpdate.changes !== 1) {
    throw new ConflictException({
      code: 'STALE_ORDER',
      message: 'This order changed. Refresh it before trying again.',
    });
  }

  if (plan.pickedDelta) {
    const lineUpdate = db
      .prepare(
        `UPDATE work_lines
         SET picked_quantity = picked_quantity + ?
         WHERE order_id = ? AND sku = ? AND picked_quantity + ? <= ordered_quantity`,
      )
      .run(
        plan.pickedDelta.quantity,
        orderId,
        plan.pickedDelta.sku,
        plan.pickedDelta.quantity,
      );
    if (lineUpdate.changes !== 1) {
      throw new ConflictException({
        code: 'INVALID_TRANSITION',
        message: 'Picked quantity cannot exceed the ordered quantity.',
      });
    }
  }
}

export function insertTransitionArtifactsInTx(
  db: DatabaseSync,
  input: {
    orderId: string;
    actionName: string;
    memberId: string;
    role: DemoRole;
    requestId: string;
    nowIso: string;
    plan: ActionTransitionPlan;
  },
): void {
  const { orderId, actionName, memberId, role, requestId, nowIso, plan } =
    input;
  if (plan.allocation) {
    db.prepare(
      'INSERT INTO allocations (order_id, reference, allocated_at) VALUES (?, ?, ?)',
    ).run(orderId, plan.allocation.reference, plan.allocation.allocatedAt);
  }
  if (plan.package) {
    db.prepare(
      'INSERT INTO packages (id, order_id, packed_at) VALUES (?, ?, ?)',
    ).run(plan.package.id, orderId, plan.package.packedAt);
  }
  if (plan.shipment) {
    db.prepare(
      'INSERT INTO shipments (order_id, carrier, tracking_number, shipped_at) VALUES (?, ?, ?, ?)',
    ).run(
      orderId,
      plan.shipment.carrier,
      plan.shipment.trackingNumber,
      plan.shipment.shippedAt,
    );
  }
  if (plan.returnInfo) {
    db.prepare(
      'INSERT INTO returns (order_id, reason, created_at) VALUES (?, ?, ?)',
    ).run(orderId, plan.returnInfo.reason, plan.returnInfo.createdAt);
  }

  db.prepare(
    `INSERT INTO work_events
     (order_id, event, label, actor_member_id, actor_role, request_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    orderId,
    `fulfillment.${actionName}`,
    plan.message,
    memberId,
    role,
    requestId,
    nowIso,
  );
}
