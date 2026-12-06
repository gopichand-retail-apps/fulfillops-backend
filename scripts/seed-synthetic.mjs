import { loadBackendModule } from './sqlite-cli-loader.mjs';

const { resolveStorageConfig } = loadBackendModule(
  'src/fulfillment/data/storage-config.ts',
  'dist/src/fulfillment/data/storage-config.js',
);
const { resolveWarehouseTimeZone } = loadBackendModule(
  'src/fulfillment/domain/warehouse-day.ts',
  'dist/src/fulfillment/domain/warehouse-day.js',
);
const { seedSyntheticDatabase } = loadBackendModule(
  'src/fulfillment/data/sqlite-seed.ts',
  'dist/src/fulfillment/data/sqlite-seed.js',
);

const dbFile =
  process.env.FULFILLOPS_DB_FILE?.trim() ||
  resolveStorageConfig({
    ...process.env,
    FULFILLOPS_STORAGE: 'sqlite',
  }).dbFile;

const defaultTimeZone = resolveWarehouseTimeZone(
  process.env.WAREHOUSE_TIME_ZONE,
);
const result = seedSyntheticDatabase(dbFile, { defaultTimeZone });
process.stdout.write(
  `Seeded synthetic fixtures into ${dbFile}: ${result.ordersCreated} created, ${result.ordersExisting} existing.\n`,
);
