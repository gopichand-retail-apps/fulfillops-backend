import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { OrderRepository } from './data/order.repository';
import {
  ALLOWED_ACTION_ROLES,
  applyTransitionPlanToOrder,
  buildActionFingerprint,
  planOrderTransition,
} from './domain/action-rules';
import type {
  DemoRole,
  FulfillmentOrder,
  WorkflowResult,
} from './domain/order';
import type { PerformOrderActionDto } from './dto/perform-order-action.dto';
import { logWorkflowEvent } from './fulfillment-workflow-log';

export const MAX_WORKFLOW_IDEMPOTENCY_ENTRIES = 1_000;

export type ResolvedActionInput = {
  orderId: string;
  warehouseId: string;
  memberId: string;
  role: DemoRole;
  key: string;
  action: PerformOrderActionDto;
  requestId: string;
};

export type IdempotencyStore = Map<
  string,
  { fingerprint: string; result: WorkflowResult }
>;

function rememberFallbackAction(
  idempotency: IdempotencyStore,
  key: string,
  fingerprint: string,
  result: WorkflowResult,
): void {
  if (idempotency.size >= MAX_WORKFLOW_IDEMPOTENCY_ENTRIES) {
    for (const oldestKey of idempotency.keys()) {
      idempotency.delete(oldestKey);
      break;
    }
  }
  idempotency.set(key, { fingerprint, result: structuredClone(result) });
}

export function executeFallbackOrderAction(params: {
  orders: OrderRepository;
  idempotency: IdempotencyStore;
  input: ResolvedActionInput;
  getOrder: (orderId: string) => FulfillmentOrder;
  now: () => number;
}): WorkflowResult {
  const { orders, idempotency, input, getOrder, now } = params;
  const { orderId, warehouseId, memberId, role, key, action, requestId } =
    input;
  const fingerprint = buildActionFingerprint({
    warehouseId,
    memberId,
    orderId,
    role,
    action,
  });
  const previous = idempotency.get(key);
  if (previous) {
    if (previous.fingerprint !== fingerprint) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Use a new idempotency key for a different action.',
      });
    }
    return { ...structuredClone(previous.result), replayed: true };
  }

  const order = getOrder(orderId);
  if (order.version !== action.version) {
    throw new ConflictException({
      code: 'STALE_ORDER',
      message: 'This order changed. Refresh it before trying again.',
    });
  }
  if (!ALLOWED_ACTION_ROLES[action.action].includes(role)) {
    throw new ForbiddenException({
      code: 'ROLE_NOT_ALLOWED',
      message: 'This action is not available for the selected warehouse role.',
    });
  }

  logWorkflowEvent(
    'fulfillops.workflow.started',
    requestId,
    action.action,
    order.status,
  );
  const nowIso = new Date(now()).toISOString();
  const plan = planOrderTransition(order, action, nowIso);
  applyTransitionPlanToOrder({
    order,
    actionName: action.action,
    plan,
    eventAt: new Date().toISOString(),
    actorRole: role,
  });
  const savedOrder = orders.save(order);
  const result: WorkflowResult = {
    order: savedOrder,
    message: plan.message,
    replayed: false,
  };
  rememberFallbackAction(idempotency, key, fingerprint, result);
  logWorkflowEvent(
    'fulfillops.workflow.completed',
    requestId,
    action.action,
    savedOrder.status,
  );
  return result;
}
