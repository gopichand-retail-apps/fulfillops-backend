import type { FulfillmentOrder, IntakeOrderInput } from '../domain/order';

export function buildIntakeOrderRecord(
  input: IntakeOrderInput,
): FulfillmentOrder {
  return {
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
}
