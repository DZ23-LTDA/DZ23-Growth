import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type typescript from 'typescript';
import { describe, expect, it } from 'vitest';

const ts = createRequire(import.meta.url)('typescript') as typeof typescript;

/*
 * F7-A4: nenhum arquivo monta mensagem para o modelo com texto de fora sem passar por `ai/safety`.
 *
 * Lê a árvore sintática (não regex). Regras, em todo `backend/api/src`:
 * 1. objeto com `role` e `content` (mensagem do modelo): `content` só pode ser texto fixo ou chamada a um montador aprovado;
 * 2. objeto com `content` e espalhamento (`{ ...m, content: x }`): idem, porque é mensagem reescrita;
 * 3. lista que tem uma mensagem não pode espalhar outra variável (`...historico`), só `<x>.messages`, que já foi montada;
 * 4. no montador da Sofia (`sofia-enterprise.prompt.ts`), campo que vem de fora só aparece como argumento da fronteira.
 *
 * O que já existia fora da regra está em PENDENTES, com o dono. A lista é EXATA: consertou, tire a linha; apareceu outra, falha.
 * Limites: não segue variável (texto guardado numa constante antes e usado em `content` é acusado, mas `content: montar(x)`
 * com montador aprovado não é aberto) e não vê mensagem montada como texto JSON na mão.
 */

const SRC = fileURLToPath(new URL('../api/src/', import.meta.url));
const PROMPT_FILE = 'ai/sofia/enterprise/sofia-enterprise.prompt.ts';
const APPROVED = new Set(['wrapUntrusted', 'externalBlock', 'buildSofiaSystemPrompt', 'buildSofiaUserPrompt']);
const BOUNDARY = new Set(['wrapUntrusted', 'externalBlock', 'inlineUntrusted']);
const EXTERNAL_FIELDS = new Set(['text', 'content', 'contactName', 'displayName', 'project', 'caption', 'filename', 'brandName']);

const PENDENTES: Record<string, string> = {
  'ai/sofia/enterprise/sofia-llm.provider.ts | message.content.slice(0, 64_000)': 'só corta mensagem já montada',
  'ai/memory/use-cases/search-memory.use-case.ts | redactAiMemoryContent(result.content)': 'resultado de busca, não mensagem; entra no prompt pela fronteira',
  'agent-executions/agent-execution.service.ts | buildAgentSystemPrompt(agent)': 'instruções que a própria empresa escreveu para o agente',
  'dashboard/dashboard-insight.service.ts | systemPrompt(attempt > 0)': 'texto fixo do servidor',
  'dashboard/dashboard-insight.service.ts | JSON.stringify(facts.payload)': 'números do painel; o título de tarefa e de cobrança, que é texto de fora, entra por `inlineUntrusted`',
  'plugins/public-sofia.ts | MARKETING_SOFIA_PROMPT': 'texto fixo do servidor',
};

function listSources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return listSources(path);
    return entry.endsWith('.ts') ? [path] : [];
  });
}

function unwrap(node: typescript.Expression): typescript.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
  return current;
}

function isSafeContent(node: typescript.Expression): boolean {
  const value = unwrap(node);
  if (ts.isStringLiteralLike(value)) return true;
  if (/^z\s*\./u.test(value.getText())) return true; // esquema zod descreve o formato, não é mensagem
  return ts.isCallExpression(value) && ts.isIdentifier(value.expression) && APPROVED.has(value.expression.text);
}

const propertyNamed = (node: typescript.ObjectLiteralExpression, name: string) => node.properties.find((property) =>
  (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === name);

function isRole(node: typescript.ObjectLiteralExpression): boolean {
  const role = propertyNamed(node, 'role');
  if (!role) return false;
  if (!ts.isPropertyAssignment(role)) return true;
  const value = unwrap(role.initializer);
  // `role: 'owner'` (acesso) não é mensagem; papel calculado é tratado como mensagem.
  return ts.isStringLiteralLike(value) ? ['system', 'user', 'assistant', 'tool', 'developer'].includes(value.text) : true;
}

function scan(text: string, fileName = 'x.ts'): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: typescript.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const content = propertyNamed(node, 'content');
      const spread = node.properties.some((property) => ts.isSpreadAssignment(property) && ts.isIdentifier(unwrap(property.expression)));
      if (content && (isRole(node) || spread)) {
        if (ts.isShorthandPropertyAssignment(content)) found.push(content.name.text);
        else if (ts.isPropertyAssignment(content) && !isSafeContent(content.initializer)) found.push(content.initializer.getText(source));
      }
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.some((element) => ts.isObjectLiteralExpression(element) && isRole(element) && propertyNamed(element, 'content'))) {
      for (const element of node.elements) {
        if (!ts.isSpreadElement(element)) continue;
        const value = unwrap(element.expression);
        if (ts.isPropertyAccessExpression(value) && value.name.text === 'messages') continue;
        if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'map') continue; // o objeto de dentro é conferido
        found.push(`...${value.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Regra 4: campos de fora usados sem a fronteira em volta. Condição (`x ? … : …`, `x.length > 0`) não leva texto. */
function scanPromptFile(text: string): string[] {
  const source = ts.createSourceFile('prompt.ts', text, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const guarded = (node: typescript.Node): boolean => {
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && BOUNDARY.has(parent.expression.text) && parent.arguments.includes(child as typescript.Expression)) return true;
      if (ts.isConditionalExpression(parent) && parent.condition === child) return true;
      if (ts.isFunctionLike(parent)) return false;
    }
    return false;
  };
  const visit = (node: typescript.Node): void => {
    if (ts.isPropertyAccessExpression(node) && EXTERNAL_FIELDS.has(node.name.text) && !guarded(node)) found.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('detector (autoteste com código SINTETICO)', () => {
  it.each([
    ['texto direto', "f({ messages: [{ role: 'user', content: body.message }] })", ['body.message']],
    ['texto colado', "f([{ role: 'user', content: `oi ${nome}` }])", ['`oi ${nome}`']],
    ['soma', "f([{ role: 'system', content: 'regra ' + nome }])", ["'regra ' + nome"]],
    ['atalho', "f([{ role: 'user', content }])", ['content']],
    ['papel calculado', 'f([{ role: r, content: x }])', ['x']],
    ['histórico espalhado', "f([{ role: 'system', content: 'ok' }, ...historico])", ['...historico']],
    ['mensagem reescrita', 'm.map((x) => ({ ...x, content: y }))', ['y']],
    ['montador não aprovado', "f([{ role: 'user', content: juntar(x) }])", ['juntar(x)']],
  ])('acusa %s', (_name, code, expected) => {
    expect(scan(code)).toEqual(expected);
  });

  it.each([
    "f([{ role: 'system', content: 'fixo' }, ...input.messages])",
    "f([{ role: 'user', content: wrapUntrusted({ kind, origin, text }, nonce) }])",
    "f([{ role: 'system', content: 'x' }, ...h.map((e) => ({ role: e.role, content: externalBlock('historico', 'c', e.content, n) }))])",
    "g({ role: 'owner', content: x })",
    'g({ content: x })',
  ])('não acusa: %s', (code) => {
    expect(scan(code)).toEqual([]);
  });

  it('no montador, campo de fora sem fronteira é acusado', () => {
    expect(scanPromptFile('const a = `Cliente: ${input.contactName}`;')).toEqual(['input.contactName']);
    expect(scanPromptFile("const a = externalBlock('mensagem', 'canal', input.text, n); const b = input.text ? 'x' : 'y';")).toEqual([]);
  });
});

describe('nenhuma mensagem para o modelo leva texto de fora cru', () => {
  const findings = listSources(SRC).flatMap((path) => {
    const file = relative(SRC, path).replace(/\\/gu, '/');
    return scan(readFileSync(path, 'utf8'), file).map((text) => `${file} | ${text}`);
  });

  it('o que sobra é exatamente a lista de pendentes', () => {
    expect([...new Set(findings)].sort()).toEqual(Object.keys(PENDENTES).sort());
  });

  it('o montador da Sofia só usa texto de fora como argumento da fronteira', () => {
    const allowed = ['route.project', 'route.displayName'];
    const raw = scanPromptFile(readFileSync(join(SRC, PROMPT_FILE), 'utf8'));
    // Os dois só escolhem o perfil (comparação com valores do servidor); o texto deles entra por `inlineUntrusted`.
    expect(raw.filter((item) => !allowed.includes(item))).toEqual([]);
  });
});
