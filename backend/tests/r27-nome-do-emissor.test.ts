import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * R27 (REV-B6, achado 9): quem usa o DZ23 lê "emissor fiscal", nunca o nome interno do programa. A tela de Integrações é a exceção: lá a pessoa
 * precisa do nome para pedir a chave. A mensagem de subida do servidor é para quem instala.
 */
const ROOT = resolve(import.meta.dirname, '../..');
const ALLOWED = ['backend/api/src/fiscal/providers/open-notas/open-notas.config.ts', 'src/components/integrations/SelfServiceIntegrationPanel.tsx', 'src/services/integrations.service.ts'];
const sources = (path: string): string[] => statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => (name === 'node_modules' ? [] : sources(join(path, name))))
  : /\.tsx?$/u.test(path) && !/\.test\./u.test(path) ? [path] : [];

/** Texto com palavras (tem espaço): identificador, chave e valor gravado no banco não contam; consulta ao banco também não. */
function textsWithTheName(path: string): string[] {
  const source = readFileSync(path, 'utf8');
  if (!source.includes('open_notas_br')) return [];
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node) ? node.text : '';
    if (/\s/u.test(text.trim()) && /(?<!')open_notas_br(?!')/u.test(text)) found.push(text.trim().slice(0, 120));
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}

describe('nome interno do emissor nos textos', () => {
  it('nenhum texto do servidor ou das telas mostra o nome interno', () => {
    const wrong = ['backend/api/src', 'backend/shared/src', 'src'].flatMap((folder) => sources(join(ROOT, folder)))
      .map((path) => ({ path: relative(ROOT, path).replaceAll('\\', '/'), texts: textsWithTheName(path) }))
      .filter(({ path, texts }) => texts.length > 0 && !ALLOWED.includes(path));
    expect(wrong).toEqual([]);
  }, 60_000);
});