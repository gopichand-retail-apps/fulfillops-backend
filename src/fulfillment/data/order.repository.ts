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
import type { PerformOrderActionDto } from '../dto/perform-order-action.dto';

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

export { InMemoryOrderRepository } from './in-memory-order.repository';
