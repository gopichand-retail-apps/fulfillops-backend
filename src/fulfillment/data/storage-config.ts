import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

export type StorageMode = 'memory' | 'sqlite';

export type StorageConfig =
  { mode: 'memory' } | { mode: 'sqlite'; dbFile: string };

export function findBackendRoot(startDir = __dirname): string {
  let current = resolve(startDir);
  for (;;) {
    const manifestPath = resolve(current, 'package.json');
    const migrationsPath = resolve(current, 'migrations');
    if (existsSync(manifestPath) && existsSync(migrationsPath)) {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        name?: unknown;
      };
      if (parsed.name === 'fulfillops-backend') {
        return current;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return resolve(startDir, '..', '..', '..');
    }
    current = parent;
  }
}

function normalizeForCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideRoot(targetPath: string, rootDir: string): boolean {
  const normalizedTarget = normalizeForCompare(targetPath);
  const normalizedRoot = normalizeForCompare(rootDir);
  const prefix = normalizedRoot.endsWith(sep)
    ? normalizedRoot
    : `${normalizedRoot}${sep}`;
  return (
    normalizedTarget === normalizedRoot || normalizedTarget.startsWith(prefix)
  );
}

export function resolveStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot = findBackendRoot(),
): StorageConfig {
  const rawMode = env.FULFILLOPS_STORAGE?.trim();
  const mode = rawMode && rawMode.length > 0 ? rawMode : 'memory';

  if (mode !== 'memory' && mode !== 'sqlite') {
    throw new Error('FULFILLOPS_STORAGE must be "memory" or "sqlite".');
  }
  if (mode === 'memory') {
    return { mode: 'memory' };
  }

  const rawDbFile = env.FULFILLOPS_DB_FILE?.trim();
  if (!rawDbFile) {
    throw new Error(
      'FULFILLOPS_DB_FILE is required when FULFILLOPS_STORAGE=sqlite.',
    );
  }
  if (rawDbFile === ':memory:' || rawDbFile.startsWith('file:')) {
    throw new Error(
      'FULFILLOPS_DB_FILE must point to a filesystem path outside the repository.',
    );
  }

  const dbFile = resolve(rawDbFile);
  if (isPathInsideRoot(dbFile, repoRoot)) {
    throw new Error(
      'FULFILLOPS_DB_FILE must point outside the backend repository directory.',
    );
  }

  return { mode: 'sqlite', dbFile };
}
