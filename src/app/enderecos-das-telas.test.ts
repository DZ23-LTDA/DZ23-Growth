// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { matchRoutes } from "react-router";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { MODULES } from "@/stores/modulesStore";
import { router } from "./router";

/*
 * PONTOS-W2 (H30): todo endereço de tela escrito no app abre uma tela. Vale para menu, atalho, paleta de comandos, aviso do sino, cartão
 * de módulo, botão e manifesto do aplicativo instalado. O catálogo de módulos apontava para `/dashboard/atendimento`, que nunca existiu:
 * a pessoa clicava e caía em "página não encontrada".
 *
 * O que conta como endereço de tela, lido pelo compilador do TypeScript:
 *   - todo texto que começa com `/dashboard`;
 *   - todo texto que começa com `/` em `to`, `href`, `route`, `path` de item ou no primeiro argumento de `navigate(...)`.
 * `${...}` vale um valor qualquer; a busca (`?`) e o `#` não contam. Só casar com o curinga `*` é não existir.
 * Endereço que começa por um valor desconhecido (`/${x}`) não dá para conferir e fica de fora.
 * Os endereços que a API manda são conferidos em `backend-navigation-target-contract.test.ts`.
 */
const SRC = join(process.cwd(), "src");
const NAVIGATION_NAMES = new Set(["to", "href", "route", "destination", "actionUrl", "link"]);
/** Não são telas do app: API, arquivos e o que o servidor web entrega fora do React. */
const NOT_SCREENS = /^\/(?:api|assets|icons|images|fonts|docs|oauth|\.well-known)(?:\/|$)|^\/\/|\.[a-z0-9]{2,5}$/iu;
/** Prefixos usados para comparar o endereço atual, nunca para abrir tela. */
const COMPARISONS = new Set(["startsWith", "includes", "endsWith", "matchPath"]);

export type Address = { file: string; line: number; address: string };

export function addressesIn(source: string, file = "x.tsx"): Address[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const constants = new Map<string, string>();
  const textOf = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return constants.get(node.text);
    if (!ts.isTemplateExpression(node)) return undefined;
    return node.templateSpans.reduce((text, span) => {
      const known = textOf(span.expression);
      // Segmento inteiro (`/x/${id}`) vale um valor; grudado no fim (`/x${busca}`) é busca ou nada.
      return `${text}${known ?? (text.endsWith("/") || /[?#]/u.test(text) || text === "" ? "valor" : "")}${span.literal.text}`;
    }, node.head.text);
  };
  const isNavigation = (node: ts.Node): boolean => {
    let parent = node.parent;
    while (ts.isJsxExpression(parent) || ts.isConditionalExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)
      || (ts.isBinaryExpression(parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(parent.operatorToken.kind))) parent = parent.parent;
    if (ts.isJsxAttribute(parent)) return NAVIGATION_NAMES.has(parent.name.getText(tree));
    if (ts.isPropertyAssignment(parent)) return NAVIGATION_NAMES.has(parent.name.getText(tree).replace(/["']/gu, ""));
    return ts.isCallExpression(parent) && /(?:^|\.)navigate$/u.test(parent.expression.getText(tree)) && parent.arguments[0] !== undefined;
  };
  const isComparison = (node: ts.Node): boolean => {
    const { parent } = node;
    if (ts.isCallExpression(parent)) return COMPARISONS.has(parent.expression.getText(tree).split(".").at(-1)!);
    return ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind);
  };
  const found: Address[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = textOf(ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer);
      if (value !== undefined) constants.set(node.name.text, value);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const address = textOf(node)!;
      const screen = /^\/dashboard(?:[/?#]|$)/u.test(address) ? !isComparison(node) : address.startsWith("/") && !address.startsWith("/valor") && isNavigation(node);
      if (screen && !NOT_SCREENS.test(address.replace(/[?#].*$/u, ""))) found.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, address });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

export function opensScreen(address: string): boolean {
  const path = address.replace(/[?#].*$/u, "") || "/";
  const last = matchRoutes(router.routes, path)?.at(-1);
  return last !== undefined && last.route.path !== "*";
}

const files = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/u.test(entry.name) && !/\.(?:test|spec|d)\.tsx?$/u.test(entry.name))
  .map((entry) => join(entry.parentPath, entry.name))
  // O Admin Master é outro aplicativo, com rotas próprias (ADM-SEP).
  .filter((path) => !/[\\/](?:(?:admin-master|test|tests)[\\/].*|AdminMasterRoot\.tsx)$/u.test(path));
const missing = (addresses: Address[]) => addresses.filter(({ address }) => !opensScreen(address)).map(({ file, line, address }) => `${file}:${line} -> ${address}`);

describe("PONTOS-W2: todo endereço de tela abre uma tela", () => {
  it("o módulo de atendimento abre a tela de mensagens", () => {
    expect(MODULES.find((module) => module.id === "inbox")?.route).toBe("/dashboard/mensagens");
  });

  it("menu, atalhos, avisos do sino, cartões e botões", () => {
    const addresses = files.flatMap((path) => addressesIn(readFileSync(path, "utf8"), relative(process.cwd(), path).split(sep).join("/")));
    expect(addresses.length).toBeGreaterThan(300);
    expect(missing(addresses)).toEqual([]);
  }, 60_000);

  it("atalhos do aplicativo instalado", () => {
    const manifests = readdirSync(join(process.cwd(), "public")).filter((name) => /manifest.*\.(?:json|webmanifest)$|\.webmanifest$/u.test(name) && !name.includes("admin"));
    expect(manifests.length).toBeGreaterThan(0);
    for (const name of manifests) {
      const manifest = JSON.parse(readFileSync(join(process.cwd(), "public", name), "utf8")) as { start_url?: string; shortcuts?: Array<{ url: string }> };
      expect([manifest.start_url ?? "/", ...(manifest.shortcuts ?? []).map(({ url }) => url)].filter((url) => !opensScreen(url)), name).toEqual([]);
    }
  });

  it.each([
    ['<Link to="/dashboard/atendimento" />', "/dashboard/atendimento"],
    ['navigate("/dashboard/nao-existe?aba=1")', "/dashboard/nao-existe?aba=1"],
    ["const item = { route: '/atendimentos' }", "/atendimentos"],
    ["const BASE = '/dashboard/nada'; <Link to={`${BASE}/${id}`} />", "/dashboard/nada/valor"],
    ["<Link to={aberto ? '/tela-que-nao-ha' : '/dashboard'} />", "/tela-que-nao-ha"],
  ])("pega o próximo endereço errado: %s", (source, address) => {
    expect(missing(addressesIn(source)).some((line) => line.endsWith(`-> ${address}`))).toBe(true);
  });

  it("não reclama do que existe nem do que não é tela", () => {
    expect(missing(addressesIn("navigate(`/dashboard/vendas?documento=${id}`); navigate(`/dashboard/configuracoes/integracoes/${id}`); fetch('/api/x'); path.startsWith('/dashboard/qualquer'); const a = { href: '/api/x' };"))).toEqual([]);
  });
});