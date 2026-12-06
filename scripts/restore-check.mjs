import { loadBackendModule } from './sqlite-cli-loader.mjs';

const { verifySqliteRestore } = loadBackendModule(
  'src/fulfillment/data/sqlite-backup.ts',
  'dist/src/fulfillment/data/sqlite-backup.js',
);

const [backupPath, sidecarPath] = process.argv.slice(2);
if (!backupPath) {
  throw new Error(
    'Usage: node scripts/restore-check.mjs <backupPath> [sidecarPath]',
  );
}

const resolvedSidecar = sidecarPath ?? `${backupPath}.counts.json`;
const manifest = verifySqliteRestore({
  backupPath,
  sidecarPath: resolvedSidecar,
});
process.stdout.write(
  `Restore check passed for ${backupPath}: ${JSON.stringify(manifest.counts)}\n`,
);
