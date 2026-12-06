import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';

type NestCliConfig = {
  sourceRoot?: string;
  entryFile?: string;
};

type PackageManifest = {
  scripts?: Record<string, string>;
};

function resolveEmittedBuildEntry(backendRoot: string): string {
  const nestCli = JSON.parse(
    readFileSync(join(backendRoot, 'nest-cli.json'), 'utf8'),
  ) as NestCliConfig;
  const sourceRoot = nestCli.sourceRoot ?? 'src';
  const entryFile = nestCli.entryFile ?? 'main';
  const entrySourcePath = resolve(backendRoot, sourceRoot, `${entryFile}.ts`);

  const tsconfigPath = join(backendRoot, 'tsconfig.build.json');
  const configResult = ts.readConfigFile(tsconfigPath, (fileName) =>
    readFileSync(fileName, 'utf8'),
  );
  if (configResult.error || !configResult.config) {
    const message = configResult.error
      ? ts.flattenDiagnosticMessageText(configResult.error.messageText, '\n')
      : 'Empty tsconfig.build.json';
    throw new Error(message);
  }

  const parsedConfig = ts.parseJsonConfigFileContent(
    configResult.config,
    ts.sys,
    backendRoot,
  );
  const program = ts.createProgram(
    parsedConfig.fileNames,
    parsedConfig.options,
  );
  const sourceFile = program.getSourceFile(entrySourcePath);
  if (!sourceFile) {
    throw new Error(
      `Entry source file not in build program: ${entrySourcePath}`,
    );
  }

  const emittedPaths: string[] = [];
  program.emit(sourceFile, (fileName) => {
    emittedPaths.push(fileName);
  });

  const jsEntry = emittedPaths.find((fileName) => fileName.endsWith('.js'));
  if (!jsEntry) {
    throw new Error(`No JavaScript entry emitted for ${entrySourcePath}`);
  }
  return relative(backendRoot, jsEntry).replaceAll('\\', '/');
}

describe('start:prod manifest script', () => {
  it('targets the JavaScript entry emitted by tsconfig.build.json and nest-cli.json', () => {
    const backendRoot = resolve(__dirname, '..');
    const emittedEntry = resolveEmittedBuildEntry(backendRoot);
    const manifest = JSON.parse(
      readFileSync(join(backendRoot, 'package.json'), 'utf8'),
    ) as PackageManifest;

    const startProd = manifest.scripts?.['start:prod'];
    expect(startProd).toBeDefined();

    const match = /^node\s+(\S+)$/.exec(startProd ?? '');
    expect(match).not.toBeNull();
    const targetPath = match?.[1] ?? '';
    const resolvedTarget = targetPath.endsWith('.js')
      ? targetPath
      : `${targetPath}.js`;
    expect(resolvedTarget).toBe(emittedEntry);
  });
});
