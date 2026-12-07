import { BadRequestException, ConflictException } from '@nestjs/common';
import type { PerformOrderActionDto } from '../dto/perform-order-action.dto';
import type {
  DemoRole,
  FulfillmentAction,
  FulfillmentOrder,
  OrderStatus,
} from './order';

export const ALLOWED_ACTION_ROLES: Record<
  FulfillmentAction,
  readonly DemoRole[]
> = {
  allocate: ['warehouse_manager'],
  pick: ['picker'],
  pack: ['packer'],
  ship: ['packer', 'warehouse_manager'],
  return: ['warehouse_manager'],
};

export type ActionTransitionPlan = {
  nextStatus: OrderStatus;
  message: string;
  allocation?: FulfillmentOrder['allocation'];
  package?: FulfillmentOrder['package'];
  shipment?: FulfillmentOrder['shipment'];
  returnInfo?: FulfillmentOrder['returnInfo'];
  pickedDelta?: { sku: string; quantity: number };
};

export function buildActionFingerprint(input: {
  warehouseId: string;
  memberId: string;
  orderId: string;
  role: DemoRole;
  action: PerformOrderActionDto;
}): string {
  return JSON.stringify({
    warehouseId: input.warehouseId,
    memberId: input.memberId,
    orderId: input.orderId,
    role: input.role,
    action: input.action.action,
    sku: input.action.sku,
    quantity: input.action.quantity,
    reason: input.action.reason,
    version: input.action.version,
  });
}

function invalidTransition(message: string): never {
  throw new ConflictException({ code: 'INVALID_TRANSITION', message });
}

function planAllocate(
  order: FulfillmentOrder,
  nowIso: string,
): ActionTransitionPlan {
  if (order.status !== 'accepted') {
    invalidTransition('Only accepted orders can be allocated.');
  }
  return {
    nextStatus: 'allocated',
    message: 'Inventory allocated to this order.',
    allocation: {
      reference: `AL-${order.orderNumber.slice(-5)}`,
      allocatedAt: nowIso,
    },
  };
}

function planPick(
  order: FulfillmentOrder,
  action: PerformOrderActionDto,
): ActionTransitionPlan {
  if (order.status !== 'allocated' && order.status !== 'picking') {
    invalidTransition('Allocate the order before picking.');
  }
  if (!action.sku || !action.quantity) {
    throw new BadRequestException({
      code: 'PICK_DETAILS_REQUIRED',
      message: 'Choose a SKU and quantity.',
    });
  }
  const item = order.items.find((candidate) => candidate.sku === action.sku);
  if (!item) {
    throw new BadRequestException({
      code: 'SKU_NOT_IN_ORDER',
      message: 'SKU is not on this order.',
    });
  }
  if (item.pickedQuantity + action.quantity > item.orderedQuantity) {
    invalidTransition('Picked quantity cannot exceed the ordered quantity.');
  }
  const nextPicked = item.pickedQuantity + action.quantity;
  const allPicked = order.items.every((candidate) =>
    candidate.sku === item.sku
      ? nextPicked === candidate.orderedQuantity
      : candidate.pickedQuantity === candidate.orderedQuantity,
  );
  const unitLabel = action.quantity === 1 ? 'unit' : 'units';
  return {
    nextStatus: allPicked ? 'picked' : 'picking',
    message: `Picked ${action.quantity} ${unitLabel} of ${item.name}.`,
    pickedDelta: { sku: item.sku, quantity: action.quantity },
  };
}

function planPack(
  order: FulfillmentOrder,
  nowIso: string,
): ActionTransitionPlan {
  if (order.status !== 'picked') {
    invalidTransition('Complete every pick before packing.');
  }
  return {
    nextStatus: 'packed',
    message: 'Package sealed and ready for shipment.',
    package: {
      id: `PKG-${order.orderNumber.slice(-5)}-01`,
      packedAt: nowIso,
    },
  };
}

function planShip(
  order: FulfillmentOrder,
  nowIso: string,
): ActionTransitionPlan {
  if (order.status !== 'packed') {
    invalidTransition('Pack the order before shipping.');
  }
  return {
    nextStatus: 'shipped',
    message: 'Simulated shipment created with ParcelPilot.',
    shipment: {
      carrier: 'ParcelPilot',
      trackingNumber: `SIM-${order.orderNumber.slice(-5)}-${order.version + 1}`,
      shippedAt: nowIso,
    },
  };
}

function planReturn(
  order: FulfillmentOrder,
  action: PerformOrderActionDto,
  nowIso: string,
): ActionTransitionPlan {
  if (order.status !== 'shipped') {
    invalidTransition('Only shipped orders can be returned.');
  }
  if (!action.reason) {
    throw new BadRequestException({
      code: 'RETURN_REASON_REQUIRED',
      message: 'Choose a return reason.',
    });
  }
  return {
    nextStatus: 'returned',
    message: `Return recorded: ${action.reason.replaceAll('_', ' ')}.`,
    returnInfo: {
      reason: action.reason,
      createdAt: nowIso,
    },
  };
}

export function planOrderTransition(
  order: FulfillmentOrder,
  action: PerformOrderActionDto,
  nowIso: string,
): ActionTransitionPlan {
  switch (action.action) {
    case 'allocate':
      return planAllocate(order, nowIso);
    case 'pick':
      return planPick(order, action);
    case 'pack':
      return planPack(order, nowIso);
    case 'ship':
      return planShip(order, nowIso);
    case 'return':
      return planReturn(order, action, nowIso);
  }
}

export function applyTransitionPlanToOrder(input: {
  order: FulfillmentOrder;
  actionName: FulfillmentAction;
  plan: ActionTransitionPlan;
  eventAt: string;
  actorRole: DemoRole;
}): void {
  const { order, actionName, plan, eventAt, actorRole } = input;
  order.status = plan.nextStatus;
  order.version += 1;
  if (plan.pickedDelta) {
    const item = order.items.find(
      (candidate) => candidate.sku === plan.pickedDelta?.sku,
    );
    if (item) {
      item.pickedQuantity += plan.pickedDelta.quantity;
    }
  }
  if (plan.allocation) order.allocation = plan.allocation;
  if (plan.package) order.package = plan.package;
  if (plan.shipment) order.shipment = plan.shipment;
  if (plan.returnInfo) order.returnInfo = plan.returnInfo;
  order.events.unshift({
    event: `fulfillment.${actionName}`,
    label: plan.message,
    at: eventAt,
    actorRole,
  });
}
