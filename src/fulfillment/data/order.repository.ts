import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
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
import {
  DEFAULT_WAREHOUSE_TIME_ZONE,
  warehouseDayKey,
} from '../domain/warehouse-day';
import type { PerformOrderActionDto } from '../dto/perform-order-action.dto';
import {
  createSeedOrders,
  createSyntheticMemberships,
  createSyntheticWarehouses,
  PRIMARY_WAREHOUSE_ID,
  SYNTHETIC_BUSINESS_ID,
} from './synthetic-fixtures';

export type OrderSearch = {
  warehouseId?: string;
  status?: string;
  query?: string;
  limit?: number;
};

export type ExecuteOrderActionCommand = {
  orderId: string;
  warehouseId: string;
  memberId: string;
  role: DemoRole;
  idempotencyKey: string;
  action: PerformOrderActionDto;
  requestId: string;
};

export interface OrderRepository {
  findAll(search: OrderSearch): FulfillmentOrder[];
  findById(orderId: string, warehouseId?: string): FulfillmentOrder | undefined;
  save(order: FulfillmentOrder): FulfillmentOrder;
  listActiveProfiles?(): WarehouseMembershipProfile[];
  findActiveProfile?(profileId: string): WarehouseMembershipProfile | undefined;
  getWarehouse?(warehouseId: string): WarehouseInfo | undefined;
  hasActiveMembership?(
    memberId: string,
    warehouseId: string,
    role: DemoRole,
  ): boolean;
  summarizeWarehouse?(
    warehouseId: string,
    nowMs: number,
    fallbackTimeZone: string,
  ): WorkflowSummary;
  intakeOrder?(input: IntakeOrderInput): IntakeOrderResult;
  executeAction?(command: ExecuteOrderActionCommand): WorkflowResult;
}

export const MAX_MEMORY_REPLAY_ENTRIES = 1_000;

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
      .map((entry) => ({
        id: entry.id,
        memberId: entry.memberId,
        role: entry.role,
        warehouseId: entry.warehouseId,
        warehouseName: entry.warehouseName,
        timeZone: entry.timeZone,
        displayName: entry.displayName,
      }));
  }

  findActiveProfile(profileId: string): WarehouseMembershipProfile | undefined {
    const found = this.memberships.find(
      (entry) => entry.id === profileId && entry.revokedAt === null,
    );
    if (!found) return undefined;
    return {
      id: found.id,
      memberId: found.memberId,
      role: found.role,
      warehouseId: found.warehouseId,
      warehouseName: found.warehouseName,
      timeZone: found.timeZone,
      displayName: found.displayName,
    };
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
    const openOrders = allOrders.filter((order) =>
      ['accepted', 'allocated', 'picking', 'picked', 'packed'].includes(
        order.status,
      ),
    );
    const atRiskCutoff = nowMs + 60 * 60_000;
    const today = warehouseDayKey(nowMs, timeZone);
    const packageIds = new Set<string>();
    for (const { package: packageInfo } of allOrders) {
      if (
        packageInfo &&
        warehouseDayKey(packageInfo.packedAt, timeZone) === today
      ) {
        packageIds.add(packageInfo.id);
      }
    }

    return {
      openOrders: openOrders.length,
      readyToPick: allOrders.filter(
        (order) => order.status === 'allocated' || order.status === 'picking',
      ).length,
      packedToday: packageIds.size,
      slaAtRisk: openOrders.filter(
        (order) => Date.parse(order.promisedAt) <= atRiskCutoff,
      ).length,
    };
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

    const order: FulfillmentOrder = {
      id: input.id,
      warehouseId: input.warehouseId,
      businessId: input.businessId,
      sourceOrderRef: input.sourceOrderRef,
      orderNumber: input.orderNumber,
      status: input.status ?? 'accepted',
      priority: input.priority,
      channel: input.channel,
      zone: input.zone,
      promisedAt: input.promisedAt,
      createdAt: input.createdAt,
      items: input.items.map((item) => ({
        ...item,
        pickedQuantity: item.pickedQuantity ?? 0,
      })),
      allocation: input.allocation ? { ...input.allocation } : null,
      package: input.package ? { ...input.package } : null,
      shipment: input.shipment ? { ...input.shipment } : null,
      returnInfo: input.returnInfo ? { ...input.returnInfo } : null,
      events: input.events
        ? input.events.map(({ event, label, at, actorRole }) => ({
            event,
            label,
            at,
            actorRole,
          }))
        : [
            {
              event: `fulfillment.${input.status ?? 'accepted'}`,
              label: 'Order accepted',
              at: input.createdAt,
              actorRole: 'system',
            },
          ],
      version: 1,
    };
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
    order.events.unshift({
      event: `fulfillment.${action.action}`,
      label: plan.message,
      at: nowIso,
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
