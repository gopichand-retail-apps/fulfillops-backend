import type { FulfillmentOrder, WorkflowSummary } from './order';
import { warehouseDayKey } from './warehouse-day';

const OPEN_ORDER_STATUSES = new Set([
  'accepted',
  'allocated',
  'picking',
  'picked',
  'packed',
]);

export function summarizeOrders(
  orders: FulfillmentOrder[],
  nowMs: number,
  timeZone: string,
): WorkflowSummary {
  const openOrders = orders.filter((order) =>
    OPEN_ORDER_STATUSES.has(order.status),
  );
  const atRiskCutoff = nowMs + 60 * 60_000;
  const today = warehouseDayKey(nowMs, timeZone);
  const packageIds = new Set<string>();

  for (const { package: packageInfo } of orders) {
    if (
      packageInfo &&
      warehouseDayKey(packageInfo.packedAt, timeZone) === today
    ) {
      packageIds.add(packageInfo.id);
    }
  }

  return {
    openOrders: openOrders.length,
    readyToPick: orders.filter(
      (order) => order.status === 'allocated' || order.status === 'picking',
    ).length,
    packedToday: packageIds.size,
    slaAtRisk: openOrders.filter(
      (order) => Date.parse(order.promisedAt) <= atRiskCutoff,
    ).length,
  };
}
