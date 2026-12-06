import type {
  WarehouseInfo,
  WarehouseMembershipProfile,
} from '../domain/order';
import { DEFAULT_WAREHOUSE_TIME_ZONE } from '../domain/warehouse-day';

export const PRIMARY_WAREHOUSE_ID = 'WH-04';
export const SECONDARY_WAREHOUSE_ID = 'WH-09';
export const SYNTHETIC_BUSINESS_ID = 'fulfillops-demo';

export function createSyntheticWarehouses(
  primaryTimeZone = DEFAULT_WAREHOUSE_TIME_ZONE,
): WarehouseInfo[] {
  return [
    {
      id: PRIMARY_WAREHOUSE_ID,
      name: 'North DC',
      timeZone: primaryTimeZone,
    },
    {
      id: SECONDARY_WAREHOUSE_ID,
      name: 'South DC',
      timeZone: 'America/New_York',
    },
  ];
}

export function createSyntheticMemberships(
  primaryTimeZone = DEFAULT_WAREHOUSE_TIME_ZONE,
): WarehouseMembershipProfile[] {
  return [
    {
      id: 'picker',
      memberId: 'picker',
      role: 'picker',
      warehouseId: PRIMARY_WAREHOUSE_ID,
      warehouseName: 'North DC',
      timeZone: primaryTimeZone,
      displayName: 'North DC · Picker',
    },
    {
      id: 'packer',
      memberId: 'packer',
      role: 'packer',
      warehouseId: PRIMARY_WAREHOUSE_ID,
      warehouseName: 'North DC',
      timeZone: primaryTimeZone,
      displayName: 'North DC · Packer',
    },
    {
      id: 'warehouse_manager',
      memberId: 'warehouse_manager',
      role: 'warehouse_manager',
      warehouseId: PRIMARY_WAREHOUSE_ID,
      warehouseName: 'North DC',
      timeZone: primaryTimeZone,
      displayName: 'North DC · Warehouse manager',
    },
    {
      id: 'wh09-picker',
      memberId: 'wh09-picker',
      role: 'picker',
      warehouseId: SECONDARY_WAREHOUSE_ID,
      warehouseName: 'South DC',
      timeZone: 'America/New_York',
      displayName: 'South DC · Picker',
    },
    {
      id: 'wh09-packer',
      memberId: 'wh09-packer',
      role: 'packer',
      warehouseId: SECONDARY_WAREHOUSE_ID,
      warehouseName: 'South DC',
      timeZone: 'America/New_York',
      displayName: 'South DC · Packer',
    },
    {
      id: 'wh09-warehouse_manager',
      memberId: 'wh09-warehouse_manager',
      role: 'warehouse_manager',
      warehouseId: SECONDARY_WAREHOUSE_ID,
      warehouseName: 'South DC',
      timeZone: 'America/New_York',
      displayName: 'South DC · Warehouse manager',
    },
  ];
}
