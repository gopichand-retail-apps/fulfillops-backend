import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { SessionActor } from '../auth/demo-session.service';
import type { OrderRepository } from './data/order.repository';
import { PRIMARY_WAREHOUSE_ID } from './data/synthetic-profiles';
import type {
  DemoRole,
  FulfillmentOrder,
  WorkflowResult,
  WorkflowSummary,
} from './domain/order';
import { DEMO_ROLES } from './domain/order';
import { summarizeOrders } from './domain/order-summary';
import { DEFAULT_WAREHOUSE_TIME_ZONE } from './domain/warehouse-day';
import type { ListOrdersQueryDto } from './dto/list-orders-query.dto';
import type { PerformOrderActionDto } from './dto/perform-order-action.dto';
import {
  executeFallbackOrderAction,
  MAX_WORKFLOW_IDEMPOTENCY_ENTRIES,
  type IdempotencyStore,
  type ResolvedActionInput,
} from './fulfillment-fallback';
import { logWorkflowEvent } from './fulfillment-workflow-log';
import { FULFILLMENT_OPTIONS, ORDER_REPOSITORY } from './fulfillment.tokens';

export { MAX_WORKFLOW_IDEMPOTENCY_ENTRIES };

export type FulfillmentOptions = { timeZone?: string; now?: () => number };
const idempotencyKeyPattern = /^[A-Za-z0-9._:-]{8,128}$/;

export type PerformOrderActionCommand = {
  orderId: string;
  warehouseId?: string;
  memberId?: string;
  role: string | undefined;
  idempotencyKey: string | undefined;
  action: PerformOrderActionDto;
  requestId: string;
};

function isDemoRole(role: string | undefined): role is DemoRole {
  return DEMO_ROLES.some((demoRole) => demoRole === role);
}

@Injectable()
export class FulfillmentService {
  private readonly idempotency: IdempotencyStore = new Map();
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

    if (this.orders.summarizeWarehouse && !this.explicitTimeZone) {
      return this.orders.summarizeWarehouse(
        scope.warehouseId,
        now,
        DEFAULT_WAREHOUSE_TIME_ZONE,
      );
    }

    const timeZone =
      this.explicitTimeZone ??
      this.orders.getWarehouse?.(scope.warehouseId)?.timeZone ??
      DEFAULT_WAREHOUSE_TIME_ZONE;
    const allOrders = this.orders.findAll({ warehouseId: scope.warehouseId });
    return summarizeOrders(allOrders, now, timeZone);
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

    return executeFallbackOrderAction({
      orders: this.orders,
      idempotency: this.idempotency,
      input: resolved,
      getOrder: (id) => this.getOrder(id),
      now: this.now,
    });
  }

  private runTransactionalAction(
    executeAction: NonNullable<OrderRepository['executeAction']>,
    input: ResolvedActionInput,
  ): WorkflowResult {
    const { orderId, warehouseId, memberId, role, key, action, requestId } =
      input;
    logWorkflowEvent(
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
      logWorkflowEvent(
        'fulfillops.workflow.completed',
        requestId,
        action.action,
        result.order.status,
      );
      return result;
    } catch (error) {
      logWorkflowEvent(
        'fulfillops.workflow.failed',
        requestId,
        action.action,
        'error',
      );
      throw error;
    }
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
}
