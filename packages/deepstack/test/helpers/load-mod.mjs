import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEEP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

let counter = 0;

export async function loadMod() {
  const sourcePath = join(DEEP_ROOT, 'mods', 'deepstack.ts');
  const source = readFileSync(sourcePath, 'utf8');
  const stripped = stripTypeScriptTypes(source, { mode: 'strip' });
  const tmpPath = join(DEEP_ROOT, 'mods', `.deep-test-${process.pid}-${counter++}.mjs`);
  writeFileSync(tmpPath, stripped, 'utf8');
  const previousRoot = process.env.DEEP_MODE_ROOT;
  process.env.DEEP_MODE_ROOT = DEEP_ROOT;
  try {
    const mod = await import(`${pathToFileURL(tmpPath).href}?v=${counter}`);
    return mod;
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    if (previousRoot === undefined) delete process.env.DEEP_MODE_ROOT;
    else process.env.DEEP_MODE_ROOT = previousRoot;
  }
}
