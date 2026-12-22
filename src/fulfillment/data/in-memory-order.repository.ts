import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  ALLOWED_ACTION_ROLES,
  applyTransitionPlanToOrder,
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
import { summarizeOrders } from '../domain/order-summary';
import { DEFAULT_WAREHOUSE_TIME_ZONE } from '../domain/warehouse-day';
import { buildIntakeOrderRecord } from './in-memory-intake';
import type {
  ExecuteOrderActionCommand,
  OrderRepository,
  OrderSearch,
} from './order.repository';
import {
  createSeedOrders,
  createSyntheticMemberships,
  createSyntheticWarehouses,
  PRIMARY_WAREHOUSE_ID,
  SYNTHETIC_BUSINESS_ID,
} from './synthetic-fixtures';

export const MAX_MEMORY_REPLAY_ENTRIES = 1_000;

function cloneProfile(
  profile: WarehouseMembershipProfile,
): WarehouseMembershipProfile {
  return {
    id: profile.id,
    memberId: profile.memberId,
    role: profile.role,
    warehouseId: profile.warehouseId,
    warehouseName: profile.warehouseName,
    timeZone: profile.timeZone,
    displayName: profile.displayName,
  };
}

export class InMemoryOrderRepository implements OrderRepository {
  private readonly orders: Map<string, FulfillmentOrder>;
  private readonly warehouses: Map<string, WarehouseInfo>;
  private readonly memberships: Array<
    WarehouseMembershipProfile & { revokedAt: string | null }
  >;
  private readonly replays = new Map<
    string,
    { fingerprint: string; result: WorkflowResult }
  >();
  private readonly now: () => number;

  constructor(
    initialOrders: FulfillmentOrder[] = createSeedOrders(),
    options?: { defaultTimeZone?: string; now?: () => number },
  ) {
    const defaultTimeZone =
      options?.defaultTimeZone ?? DEFAULT_WAREHOUSE_TIME_ZONE;
    this.now = options?.now ?? Date.now;
    this.warehouses = new Map(
      createSyntheticWarehouses(defaultTimeZone).map((warehouse) => [
        warehouse.id,
        { ...warehouse },
      ]),
    );
    this.memberships = createSyntheticMemberships(defaultTimeZone).map(
      (profile) => ({ ...profile, revokedAt: null }),
    );
    this.orders = new Map(
      initialOrders.map((order) => {
        const clone = structuredClone(order);
        clone.warehouseId ??= PRIMARY_WAREHOUSE_ID;
        clone.businessId ??= SYNTHETIC_BUSINESS_ID;
        clone.sourceOrderRef ??= clone.orderNumber;
        return [clone.id, clone];
      }),
    );
  }

  listActiveProfiles(): WarehouseMembershipProfile[] {
    return this.memberships
      .filter((entry) => entry.revokedAt === null)
      .map(cloneProfile);
  }

  findActiveProfile(profileId: string): WarehouseMembershipProfile | undefined {
    const found = this.memberships.find(
      (entry) => entry.id === profileId && entry.revokedAt === null,
    );
    return found ? cloneProfile(found) : undefined;
  }

  getWarehouse(warehouseId: string): WarehouseInfo | undefined {
    const warehouse = this.warehouses.get(warehouseId);
    return warehouse ? { ...warehouse } : undefined;
  }

  hasActiveMembership(
    memberId: string,
    warehouseId: string,
    role: DemoRole,
  ): boolean {
    return this.memberships.some(
      (entry) =>
        entry.memberId === memberId &&
        entry.warehouseId === warehouseId &&
        entry.role === role &&
        entry.revokedAt === null,
    );
  }

  revokeMembership(memberId: string, warehouseId: string): void {
    const timestamp = new Date(this.now()).toISOString();
    for (const entry of this.memberships) {
      if (entry.memberId === memberId && entry.warehouseId === warehouseId) {
        entry.revokedAt = timestamp;
      }
    }
  }

  findAll(search: OrderSearch): FulfillmentOrder[] {
    const warehouseId = search.warehouseId ?? PRIMARY_WAREHOUSE_ID;
    const normalizedQuery = search.query?.trim().toLowerCase();
    return [...this.orders.values()]
      .filter(
        (order) => (order.warehouseId ?? PRIMARY_WAREHOUSE_ID) === warehouseId,
      )
      .filter(
        (order) =>
          !search.status ||
          search.status === 'all' ||
          order.status === search.status,
      )
      .filter((order) => {
        if (!normalizedQuery) return true;
        const searchable = [
          order.orderNumber,
          order.channel,
          order.zone,
          ...order.items.flatMap((item) => [item.sku, item.name]),
        ]
          .join(' ')
          .toLowerCase();
        return searchable.includes(normalizedQuery);
      })
      .sort((left, right) => left.promisedAt.localeCompare(right.promisedAt))
      .slice(0, search.limit)
      .map((order) => structuredClone(order));
  }

  findById(
    orderId: string,
    warehouseId?: string,
  ): FulfillmentOrder | undefined {
    const order = this.orders.get(orderId);
    if (!order) return undefined;
    if (
      warehouseId &&
      (order.warehouseId ?? PRIMARY_WAREHOUSE_ID) !== warehouseId
    ) {
      return undefined;
    }
    return structuredClone(order);
  }

  save(order: FulfillmentOrder): FulfillmentOrder {
    const savedOrder = structuredClone(order);
    savedOrder.warehouseId ??= PRIMARY_WAREHOUSE_ID;
    this.orders.set(order.id, savedOrder);
    return structuredClone(savedOrder);
  }

  summarizeWarehouse(
    warehouseId: string,
    nowMs: number,
    fallbackTimeZone: string,
  ): WorkflowSummary {
    const allOrders = this.findAll({ warehouseId });
    const timeZone =
      this.getWarehouse(warehouseId)?.timeZone ?? fallbackTimeZone;
    return summarizeOrders(allOrders, nowMs, timeZone);
  }

  intakeOrder(input: IntakeOrderInput): IntakeOrderResult {
    const existing = [...this.orders.values()].find(
      (candidate) =>
        (candidate.businessId ?? SYNTHETIC_BUSINESS_ID) === input.businessId &&
        (candidate.warehouseId ?? PRIMARY_WAREHOUSE_ID) === input.warehouseId &&
        (candidate.sourceOrderRef ?? candidate.orderNumber) ===
          input.sourceOrderRef,
    );
    if (existing) {
      return { order: structuredClone(existing), created: false };
    }

    const order = buildIntakeOrderRecord(input);
    this.orders.set(order.id, structuredClone(order));
    return { order: structuredClone(order), created: true };
  }

  executeAction(command: ExecuteOrderActionCommand): WorkflowResult {
    const { orderId, warehouseId, memberId, role, idempotencyKey, action } =
      command;
    if (!this.hasActiveMembership(memberId, warehouseId, role)) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }

    const fingerprint = buildActionFingerprint({
      warehouseId,
      memberId,
      orderId,
      role,
      action,
    });
    const replayKey = `${warehouseId}:${memberId}:${idempotencyKey}`;
    const existingReplay = this.replays.get(replayKey);
    if (existingReplay) {
      if (existingReplay.fingerprint !== fingerprint) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'Use a new idempotency key for a different action.',
        });
      }
      return { ...structuredClone(existingReplay.result), replayed: true };
    }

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
    applyTransitionPlanToOrder({
      order,
      actionName: action.action,
      plan,
      eventAt: nowIso,
      actorRole: role,
    });

    const saved = this.save(order);
    const result: WorkflowResult = {
      order: saved,
      message: plan.message,
      replayed: false,
    };
    if (this.replays.size >= MAX_MEMORY_REPLAY_ENTRIES) {
      for (const oldest of this.replays.keys()) {
        this.replays.delete(oldest);
        break;
      }
    }
    this.replays.set(replayKey, {
      fingerprint,
      result: structuredClone(result),
    });
    return result;
  }
}
