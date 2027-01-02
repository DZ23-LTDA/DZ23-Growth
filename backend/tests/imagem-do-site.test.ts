import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

/*
 * A imagem do site e a do Admin recebem o repositório sem `backend`, a não ser `backend/shared` (`.dockerignore` da raiz). Um arquivo da
 * tela que importe outra parte do servidor compila aqui e não na imagem. A prova completa é `npm run build:container`.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const IN_THE_IMAGE = ['src', 'packages', 'backend/shared/src'];
const pathOf = (path: string) => relative(ROOT, path).split(sep).join('/');
const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
  const path = join(folder, entry.name);
  if (entry.isDirectory()) return ['node_modules', 'dist', '__tests__'].includes(entry.name) || pathOf(path) === 'src/test' ? [] : files(path);
  return /\.[cm]?[jt]sx?$/u.test(entry.name) && !/\.(?:test|spec)\./u.test(entry.name) ? [path] : [];
});

/** O que o arquivo importa (inclusive só tipo, `import()`, `export … from` e `new URL`) de dentro de `backend` e fora de `backend/shared`. */
function missingInTheImage(path: string, text: string): string[] {
  const targets = [...text.matchAll(/(?:\bfrom|\bimport|\brequire|\bimport\.meta\.glob|\bnew URL)\s*\(?\s*(["'`])(\.{1,2}\/[^"'`]+)\1/gu)].map((match) => pathOf(resolve(dirname(path), match[2]!)));
  return targets.filter((target) => target.startsWith('backend/') && !target.startsWith('backend/shared/')).map((target) => `${pathOf(path)} -> ${target}`);
}

it('a tela e o que ela usa só importam do servidor o que entra na imagem', () => {
  expect(IN_THE_IMAGE.flatMap((folder) => files(join(ROOT, folder))).flatMap((path) => missingInTheImage(path, readFileSync(path, 'utf8')))).toEqual([]);
}, 60_000);

it('o .dockerignore da raiz só devolve backend/shared', () => {
  const lines = readFileSync(join(ROOT, '.dockerignore'), 'utf8').split(/\r?\n/u).map((line) => line.trim());
  expect(lines).toContain('backend');
  expect(lines.filter((line) => line.startsWith('!') && line.includes('backend'))).toEqual(['!backend/shared']);
});

it.each([
  ['import regras from "../../backend/data/regras-fiscais/reforma.json";', 1],
  ["export { x } from '../../backend/api/src/a.js';", 1],
  ["import type { X } from '../../backend/api/src/a';", 1],
  ["const regras = await import('../../backend/data/a.json');", 1],
  ["import '../../backend/data/a.json';", 1],
  ['import { x } from "../../backend/shared/src/a";', 0],
  ['import { x } from "@/lib/api";', 0],
])('o vigia lê %j', (text, count) => {
  expect(missingInTheImage(join(ROOT, 'src', 'pages', 'tela.tsx'), text)).toHaveLength(count);
});
