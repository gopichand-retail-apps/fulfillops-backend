import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { SessionActor } from '../auth/demo-session.service';
import type { OrderRepository } from './data/order.repository';
import { PRIMARY_WAREHOUSE_ID } from './data/synthetic-profiles';
import {
  ALLOWED_ACTION_ROLES,
  buildActionFingerprint,
  planOrderTransition,
} from './domain/action-rules';
import type {
  DemoRole,
  FulfillmentAction,
  FulfillmentOrder,
  OrderEvent,
  WorkflowResult,
  WorkflowSummary,
} from './domain/order';
import { DEMO_ROLES } from './domain/order';
import {
  DEFAULT_WAREHOUSE_TIME_ZONE,
  warehouseDayKey,
} from './domain/warehouse-day';
import type { ListOrdersQueryDto } from './dto/list-orders-query.dto';
import type { PerformOrderActionDto } from './dto/perform-order-action.dto';
import { FULFILLMENT_OPTIONS, ORDER_REPOSITORY } from './fulfillment.tokens';

export type FulfillmentOptions = { timeZone?: string; now?: () => number };
const idempotencyKeyPattern = /^[A-Za-z0-9._:-]{8,128}$/;
export const MAX_WORKFLOW_IDEMPOTENCY_ENTRIES = 1_000;
export type PerformOrderActionCommand = {
  orderId: string;
  warehouseId?: string;
  memberId?: string;
  role: string | undefined;
  idempotencyKey: string | undefined;
  action: PerformOrderActionDto;
  requestId: string;
};

type ResolvedActionInput = {
  orderId: string;
  warehouseId: string;
  memberId: string;
  role: DemoRole;
  key: string;
  action: PerformOrderActionDto;
  requestId: string;
};

function isDemoRole(role: string | undefined): role is DemoRole {
  return DEMO_ROLES.some((demoRole) => demoRole === role);
}

@Injectable()
export class FulfillmentService {
  private readonly idempotency = new Map<
    string,
    { fingerprint: string; result: WorkflowResult }
  >();

  private readonly explicitTimeZone: string | undefined;
  private readonly now: () => number;

  constructor(
    @Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository,
    @Optional() @Inject(FULFILLMENT_OPTIONS) options?: FulfillmentOptions,
  ) {
    this.explicitTimeZone = options?.timeZone;
    this.now = options?.now ?? Date.now;
  }

  listOrders(
    query: ListOrdersQueryDto,
    actor?: SessionActor,
  ): FulfillmentOrder[] {
    const scope = this.resolveScope(actor, query.warehouseId);
    return this.orders.findAll({
      warehouseId: scope.warehouseId,
      status: query.status,
      query: query.q,
      limit: query.limit ?? 50,
    });
  }

  getOrder(orderId: string, actor?: SessionActor): FulfillmentOrder {
    const scope = this.resolveScope(actor);
    const order = this.orders.findById(orderId, scope.warehouseId);
    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }
    return order;
  }

  getReturns(
    actor?: SessionActor,
    requestedWarehouseId?: string,
  ): FulfillmentOrder[] {
    const scope = this.resolveScope(actor, requestedWarehouseId);
    return this.orders.findAll({
      warehouseId: scope.warehouseId,
      status: 'returned',
      limit: 50,
    });
  }

  getSummary(
    actor?: SessionActor,
    requestedWarehouseId?: string,
  ): WorkflowSummary {
    const scope = this.resolveScope(actor, requestedWarehouseId);
    const now = this.now();
    const timeZone =
      this.explicitTimeZone ??
      this.orders.getWarehouse?.(scope.warehouseId)?.timeZone ??
      DEFAULT_WAREHOUSE_TIME_ZONE;

    if (this.orders.summarizeWarehouse && !this.explicitTimeZone) {
      return this.orders.summarizeWarehouse(scope.warehouseId, now, timeZone);
    }

    const allOrders = this.orders.findAll({ warehouseId: scope.warehouseId });
    const openOrders = allOrders.filter((order) =>
      ['accepted', 'allocated', 'picking', 'picked', 'packed'].includes(
        order.status,
      ),
    );
    const atRiskCutoff = now + 60 * 60_000;

    return {
      openOrders: openOrders.length,
      readyToPick: allOrders.filter(
        (order) => order.status === 'allocated' || order.status === 'picking',
      ).length,
      packedToday: this.countPackedToday(allOrders, now, timeZone),
      slaAtRisk: openOrders.filter(
        (order) => Date.parse(order.promisedAt) <= atRiskCutoff,
      ).length,
    };
  }

  private countPackedToday(
    orders: FulfillmentOrder[],
    now: number,
    timeZone: string,
  ): number {
    const today = warehouseDayKey(now, timeZone);
    const packageIds = new Set<string>();
    for (const { package: packageInfo } of orders) {
      if (
        packageInfo &&
        warehouseDayKey(packageInfo.packedAt, timeZone) === today
      ) {
        packageIds.add(packageInfo.id);
      }
    }
    return packageIds.size;
  }

  performAction(command: PerformOrderActionCommand): WorkflowResult {
    const {
      orderId,
      warehouseId: suppliedWarehouseId,
      memberId: suppliedMemberId,
      role: roleHeader,
      idempotencyKey,
      action,
      requestId,
    } = command;
    const role = this.requireRole(roleHeader);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const warehouseId = suppliedWarehouseId ?? PRIMARY_WAREHOUSE_ID;
    const memberId = suppliedMemberId ?? role;

    const executeAction = this.orders.executeAction?.bind(this.orders);
    const resolved: ResolvedActionInput = {
      orderId,
      warehouseId,
      memberId,
      role,
      key,
      action,
      requestId,
    };
    if (executeAction) {
      return this.runTransactionalAction(executeAction, resolved);
    }

    return this.runFallbackAction(resolved);
  }

  private runTransactionalAction(
    executeAction: NonNullable<OrderRepository['executeAction']>,
    input: ResolvedActionInput,
  ): WorkflowResult {
    const { orderId, warehouseId, memberId, role, key, action, requestId } =
      input;
    this.logWorkflow(
      'fulfillops.workflow.started',
      requestId,
      action.action,
      'pending',
    );
    try {
      const result = executeAction({
        orderId,
        warehouseId,
        memberId,
        role,
        idempotencyKey: key,
        action,
        requestId,
      });
      this.logWorkflow(
        'fulfillops.workflow.completed',
        requestId,
        action.action,
        result.order.status,
      );
      return result;
    } catch (error) {
      this.logWorkflow(
        'fulfillops.workflow.failed',
        requestId,
        action.action,
        'error',
      );
      throw error;
    }
  }

  private runFallbackAction(input: ResolvedActionInput): WorkflowResult {
    const { orderId, warehouseId, memberId, role, key, action, requestId } =
      input;
    const fingerprint = buildActionFingerprint({
      warehouseId,
      memberId,
      orderId,
      role,
      action,
    });
    const previous = this.idempotency.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'Use a new idempotency key for a different action.',
        });
      }
      return { ...structuredClone(previous.result), replayed: true };
    }

    const order = this.getOrder(orderId);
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

    this.logWorkflow(
      'fulfillops.workflow.started',
      requestId,
      action.action,
      order.status,
    );
    const nowIso = new Date(this.now()).toISOString();
    const plan = planOrderTransition(order, action, nowIso);
    order.status = plan.nextStatus;
    order.version += 1;
    if (plan.pickedDelta) {
      const item = order.items.find(
        (candidate) => candidate.sku === plan.pickedDelta?.sku,
      );
      if (item) item.pickedQuantity += plan.pickedDelta.quantity;
    }
    if (plan.allocation) order.allocation = plan.allocation;
    if (plan.package) order.package = plan.package;
    if (plan.shipment) order.shipment = plan.shipment;
    if (plan.returnInfo) order.returnInfo = plan.returnInfo;
    order.events.unshift(this.createEvent(action.action, plan.message, role));
    const savedOrder = this.orders.save(order);
    const result = {
      order: savedOrder,
      message: plan.message,
      replayed: false,
    };
    this.rememberAction(key, fingerprint, result);
    this.logWorkflow(
      'fulfillops.workflow.completed',
      requestId,
      action.action,
      savedOrder.status,
    );
    return result;
  }

  private resolveScope(
    actor?: SessionActor,
    requestedWarehouseId?: string,
  ): { warehouseId: string } {
    if (!actor) {
      return { warehouseId: requestedWarehouseId ?? PRIMARY_WAREHOUSE_ID };
    }
    if (requestedWarehouseId && requestedWarehouseId !== actor.warehouseId) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }
    if (
      this.orders.hasActiveMembership &&
      !this.orders.hasActiveMembership(
        actor.memberId,
        actor.warehouseId,
        actor.role,
      )
    ) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }
    return { warehouseId: actor.warehouseId };
  }

  private requireRole(role: string | undefined): DemoRole {
    if (!isDemoRole(role)) {
      throw new UnauthorizedException({
        code: 'DEMO_ROLE_REQUIRED',
        message: 'Select a demo warehouse role to perform this action.',
      });
    }
    return role;
  }

  private requireIdempotencyKey(key: string | undefined): string {
    if (!key || !idempotencyKeyPattern.test(key)) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'A valid Idempotency-Key header is required.',
      });
    }
    return key;
  }

  private createEvent(
    action: FulfillmentAction,
    label: string,
    actorRole: DemoRole,
  ): OrderEvent {
    return {
      event: `fulfillment.${action}`,
      label,
      at: new Date().toISOString(),
      actorRole,
    };
  }

  private rememberAction(
    key: string,
    fingerprint: string,
    result: WorkflowResult,
  ): void {
    if (this.idempotency.size >= MAX_WORKFLOW_IDEMPOTENCY_ENTRIES) {
      for (const oldestKey of this.idempotency.keys()) {
        this.idempotency.delete(oldestKey);
        break;
      }
    }
    this.idempotency.set(key, { fingerprint, result: structuredClone(result) });
  }

  private logWorkflow(
    eventName: string,
    requestId: string,
    action: FulfillmentAction,
    status: string,
  ): void {
    process.stdout.write(
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        level: eventName.endsWith('.failed') ? 'WARN' : 'INFO',
        service: 'fulfillops-api',
        environment: process.env.NODE_ENV ?? 'development',
        eventName,
        requestId,
        outcome: eventName.endsWith('.failed') ? 'failure' : 'success',
        metadata: { action, orderStatus: status },
      })}\n`,
    );
  }
}
