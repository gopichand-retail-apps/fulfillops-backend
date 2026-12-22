import type {
  FulfillmentOrder,
  IntakeOrderInput,
  OrderStatus,
} from '../domain/order';
import {
  PRIMARY_WAREHOUSE_ID,
  SECONDARY_WAREHOUSE_ID,
  SYNTHETIC_BUSINESS_ID,
} from './synthetic-profiles';

export {
  PRIMARY_WAREHOUSE_ID,
  SECONDARY_WAREHOUSE_ID,
  SYNTHETIC_BUSINESS_ID,
  createSyntheticMemberships,
  createSyntheticWarehouses,
} from './synthetic-profiles';

function dateOffset(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function createEvents(status: OrderStatus): FulfillmentOrder['events'] {
  const labels: Record<OrderStatus, string> = {
    accepted: 'Order accepted',
    allocated: 'Inventory allocated',
    picking: 'Picking started',
    picked: 'Pick complete',
    packed: 'Package sealed',
    shipped: 'Shipment simulated',
    returned: 'Return recorded',
  };
  const progression: OrderStatus[] = [
    'accepted',
    'allocated',
    'picking',
    'picked',
    'packed',
    'shipped',
    'returned',
  ];
  const endIndex = progression.indexOf(status);

  return progression.slice(0, endIndex + 1).map((event, index) => ({
    event: `fulfillment.${event}`,
    label: labels[event],
    at: dateOffset(-55 + index * 8),
    actorRole: index === 0 ? 'system' : 'warehouse_manager',
  }));
}

type SeedOrderInput = {
  warehouseId?: string;
  orderNumber: string;
  status: OrderStatus;
  priority: FulfillmentOrder['priority'];
  promisedInMinutes: number;
  items: FulfillmentOrder['items'];
  zone: string;
  channel?: FulfillmentOrder['channel'];
};

function createSeedOrder(input: SeedOrderInput): FulfillmentOrder {
  const {
    warehouseId = PRIMARY_WAREHOUSE_ID,
    orderNumber,
    status,
    priority,
    promisedInMinutes,
    items,
    zone,
    channel = 'direct',
  } = input;
  const stageIndex = [
    'accepted',
    'allocated',
    'picking',
    'picked',
    'packed',
    'shipped',
    'returned',
  ].indexOf(status);
  const hasAllocation = stageIndex >= 1;
  const hasPackage = stageIndex >= 4;
  const hasShipment = stageIndex >= 5;
  const isReturned = status === 'returned';
  const reference = `AL-${orderNumber.slice(-5)}`;

  return {
    id: orderNumber,
    warehouseId,
    businessId: SYNTHETIC_BUSINESS_ID,
    sourceOrderRef: orderNumber,
    orderNumber,
    status,
    priority,
    channel,
    zone,
    promisedAt: dateOffset(promisedInMinutes),
    createdAt: dateOffset(-55),
    items,
    allocation: hasAllocation
      ? { reference, allocatedAt: dateOffset(-38) }
      : null,
    package: hasPackage
      ? { id: `PKG-${orderNumber.slice(-5)}-01`, packedAt: dateOffset(-12) }
      : null,
    shipment: hasShipment
      ? {
          carrier: 'ParcelPilot',
          trackingNumber: `SIM-${orderNumber.slice(-5)}-01`,
          shippedAt: dateOffset(-5),
        }
      : null,
    returnInfo: isReturned
      ? { reason: 'wrong_item', createdAt: dateOffset(-2) }
      : null,
    events: createEvents(status),
    version: 1,
  };
}

export function createSeedOrders(): FulfillmentOrder[] {
  const rowSets: SeedOrderInput[] = [
    {
      orderNumber: 'FO-48291',
      status: 'accepted',
      priority: 'expedite',
      promisedInMinutes: 28,
      zone: 'A-03',
      items: [
        {
          sku: 'AUR-220',
          name: 'Studio headphones',
          location: 'A-03-14',
          orderedQuantity: 2,
          pickedQuantity: 0,
        },
        {
          sku: 'CAB-118',
          name: 'Braided USB-C cable',
          location: 'A-03-18',
          orderedQuantity: 1,
          pickedQuantity: 0,
        },
      ],
    },
    {
      orderNumber: 'FO-48277',
      status: 'allocated',
      priority: 'high',
      promisedInMinutes: 76,
      zone: 'C-11',
      channel: 'marketplace',
      items: [
        {
          sku: 'LMP-406',
          name: 'Task lamp, graphite',
          location: 'C-11-02',
          orderedQuantity: 1,
          pickedQuantity: 0,
        },
        {
          sku: 'ORG-044',
          name: 'Desk organizer',
          location: 'C-11-08',
          orderedQuantity: 2,
          pickedQuantity: 0,
        },
      ],
    },
    {
      orderNumber: 'FO-48262',
      status: 'picking',
      priority: 'expedite',
      promisedInMinutes: 14,
      zone: 'B-05',
      items: [
        {
          sku: 'MUG-008',
          name: 'Thermal travel mug',
          location: 'B-05-07',
          orderedQuantity: 2,
          pickedQuantity: 1,
        },
        {
          sku: 'BOT-214',
          name: 'Insulated bottle',
          location: 'B-05-10',
          orderedQuantity: 1,
          pickedQuantity: 0,
        },
      ],
    },
    {
      orderNumber: 'FO-48249',
      status: 'picked',
      priority: 'standard',
      promisedInMinutes: 124,
      zone: 'D-02',
      items: [
        {
          sku: 'PLN-031',
          name: 'Weekly planner',
          location: 'D-02-04',
          orderedQuantity: 1,
          pickedQuantity: 1,
        },
        {
          sku: 'PEN-672',
          name: 'Fountain pen set',
          location: 'D-02-09',
          orderedQuantity: 1,
          pickedQuantity: 1,
        },
      ],
    },
    {
      orderNumber: 'FO-48214',
      status: 'packed',
      priority: 'high',
      promisedInMinutes: 52,
      zone: 'E-08',
      channel: 'marketplace',
      items: [
        {
          sku: 'BLN-511',
          name: 'Wool blend throw',
          location: 'E-08-03',
          orderedQuantity: 1,
          pickedQuantity: 1,
        },
      ],
    },
    {
      orderNumber: 'FO-48198',
      status: 'shipped',
      priority: 'standard',
      promisedInMinutes: -22,
      zone: 'F-01',
      items: [
        {
          sku: 'TRV-090',
          name: 'Carry-on packing cubes',
          location: 'F-01-05',
          orderedQuantity: 1,
          pickedQuantity: 1,
        },
      ],
    },
    {
      orderNumber: 'FO-48186',
      status: 'returned',
      priority: 'standard',
      promisedInMinutes: -88,
      zone: 'C-11',
      channel: 'store_transfer',
      items: [
        {
          sku: 'ORG-044',
          name: 'Desk organizer',
          location: 'C-11-08',
          orderedQuantity: 1,
          pickedQuantity: 1,
        },
      ],
    },
    {
      orderNumber: 'FO-48175',
      status: 'accepted',
      priority: 'high',
      promisedInMinutes: 168,
      zone: 'G-04',
      items: [
        {
          sku: 'KET-301',
          name: 'Electric kettle, matte',
          location: 'G-04-12',
          orderedQuantity: 1,
          pickedQuantity: 0,
        },
      ],
    },
    {
      warehouseId: SECONDARY_WAREHOUSE_ID,
      orderNumber: 'FO-90101',
      status: 'accepted',
      priority: 'high',
      promisedInMinutes: 45,
      zone: 'S-01',
      items: [
        {
          sku: 'AUR-220',
          name: 'Studio headphones',
          location: 'S-01-04',
          orderedQuantity: 1,
          pickedQuantity: 0,
        },
      ],
    },
    {
      warehouseId: SECONDARY_WAREHOUSE_ID,
      orderNumber: 'FO-90102',
      status: 'allocated',
      priority: 'standard',
      promisedInMinutes: 95,
      zone: 'S-02',
      channel: 'marketplace',
      items: [
        {
          sku: 'KET-301',
          name: 'Electric kettle, matte',
          location: 'S-02-09',
          orderedQuantity: 2,
          pickedQuantity: 0,
        },
      ],
    },
  ];
  return rowSets.map(createSeedOrder);
}

export function toIntakeInput(order: FulfillmentOrder): IntakeOrderInput {
  return {
    id: order.id,
    warehouseId: order.warehouseId ?? PRIMARY_WAREHOUSE_ID,
    businessId: order.businessId ?? SYNTHETIC_BUSINESS_ID,
    sourceOrderRef: order.sourceOrderRef ?? order.orderNumber,
    orderNumber: order.orderNumber,
    status: order.status,
    priority: order.priority,
    channel: order.channel,
    zone: order.zone,
    promisedAt: order.promisedAt,
    createdAt: order.createdAt,
    items: order.items,
    allocation: order.allocation,
    package: order.package,
    shipment: order.shipment,
    returnInfo: order.returnInfo,
    events: order.events.map((event) => ({
      ...event,
      requestId: 'seed-synthetic',
    })),
    requestId: 'seed-synthetic',
  };
}
