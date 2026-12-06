import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
let tsNodeRegistered = false;

export function loadBackendModule(srcRelativePath, distRelativePath) {
  const srcPath = resolve(srcRelativePath);
  if (existsSync(srcPath)) {
    if (!tsNodeRegistered) {
      require('ts-node').register({ transpileOnly: true });
      tsNodeRegistered = true;
    }
    return require(srcPath);
  }
  return require(resolve(distRelativePath));
}
