import { DEFAULT_WAREHOUSE_TIME_ZONE } from '../domain/warehouse-day';
import { openAndMigrateSqliteDatabase } from './sqlite-migrations';
import { SqliteOrderRepository } from './sqlite-order.repository';
import {
  createSeedOrders,
  createSyntheticMemberships,
  createSyntheticWarehouses,
  toIntakeInput,
} from './synthetic-fixtures';

export function seedSyntheticDatabase(
  dbFile: string,
  options?: { defaultTimeZone?: string; migrationsDir?: string },
): { ordersCreated: number; ordersExisting: number } {
  const defaultTimeZone =
    options?.defaultTimeZone ?? DEFAULT_WAREHOUSE_TIME_ZONE;
  const db = openAndMigrateSqliteDatabase(dbFile, {
    migrationsDir: options?.migrationsDir,
  });

  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const insertWarehouse = db.prepare(
        'INSERT OR IGNORE INTO warehouses (id, name, time_zone) VALUES (?, ?, ?)',
      );
      for (const warehouse of createSyntheticWarehouses(defaultTimeZone)) {
        insertWarehouse.run(warehouse.id, warehouse.name, warehouse.timeZone);
      }

      const insertMember = db.prepare(
        'INSERT OR IGNORE INTO members (id, display_name) VALUES (?, ?)',
      );
      const insertMembership = db.prepare(
        `INSERT OR IGNORE INTO warehouse_memberships
         (member_id, warehouse_id, role, revoked_at) VALUES (?, ?, ?, NULL)`,
      );
      for (const profile of createSyntheticMemberships(defaultTimeZone)) {
        insertMember.run(profile.memberId, profile.displayName);
        insertMembership.run(
          profile.memberId,
          profile.warehouseId,
          profile.role,
        );
      }
      db.exec('COMMIT;');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK;');
      throw error;
    }
  } finally {
    db.close();
  }

  const repo = new SqliteOrderRepository(dbFile, {
    migrationsDir: options?.migrationsDir,
  });
  let ordersCreated = 0;
  let ordersExisting = 0;
  try {
    for (const order of createSeedOrders()) {
      const result = repo.intakeOrder(toIntakeInput(order));
      if (result.created) ordersCreated += 1;
      else ordersExisting += 1;
    }
  } finally {
    repo.close();
  }
  return { ordersCreated, ordersExisting };
}
