import { loadBackendModule } from './sqlite-cli-loader.mjs';

const { createSqliteBackup } = loadBackendModule(
  'src/fulfillment/data/sqlite-backup.ts',
  'dist/src/fulfillment/data/sqlite-backup.js',
);

const [dbFile, backupPath, sidecarPath] = process.argv.slice(2);
if (!dbFile || !backupPath) {
  throw new Error(
    'Usage: node scripts/backup-sqlite.mjs <dbFile> <backupPath> [sidecarPath]',
  );
}

const resolvedSidecar = sidecarPath ?? `${backupPath}.counts.json`;
const manifest = createSqliteBackup({
  dbFile,
  backupPath,
  sidecarPath: resolvedSidecar,
});
process.stdout.write(`${JSON.stringify(manifest)}\n`);
