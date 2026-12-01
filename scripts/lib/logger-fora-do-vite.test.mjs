// O logger do front é importado fora do Vite (specs do Playwright via auth-mappers).
// Lá `import.meta.env` não existe; carregar o módulo não pode quebrar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('src/lib/logger.ts carrega fora do Vite (Node puro) e registra sem lançar', async () => {
  const logger = await import(pathToFileURL(resolve(RAIZ, 'src/lib/logger.ts')).href);
  assert.equal(typeof logger.logError, 'function');
  assert.doesNotThrow(() => logger.logInfo?.('teste', 'fora do vite'));
});
