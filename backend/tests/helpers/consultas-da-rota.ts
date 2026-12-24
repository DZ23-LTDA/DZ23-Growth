/**
 * F7-K7: lê o código das rotas GET e diz, para cada uma, qual esquema a documentação publica
 * (`documentQuery`/`documentParams`) e qual esquema o manipulador usa para conferir o pedido.
 * "Mesmo objeto" = os dois nomes apontam para a MESMA declaração no código.
 */
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

export interface SchemaRef { readonly id: string; readonly name: string }

export interface GetRoute {
  /** Arquivo da rota, a partir de `api/src`. */
  readonly file: string;
  readonly line: number;
  /** Ausente quando o caminho só se sabe em execução (rotas montadas em laço). */
  readonly path?: string;
  readonly documented: { readonly query?: SchemaRef; readonly params?: SchemaRef; readonly noFilters: boolean };
  readonly parsed: { readonly query: readonly SchemaRef[]; readonly params: readonly SchemaRef[] };
}

const ROOT = fileURLToPath(new URL('../../api/src/', import.meta.url)).replaceAll('\\', '/');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) return sources(`${path}/`);
    return path.endsWith('.ts') ? [path] : [];
  });
}

export function readGetRoutes(): GetRoute[] {
  const program = ts.createProgram(sources(ROOT), {
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022, noEmit: true, skipLibCheck: true, types: [],
  });
  const checker = program.getTypeChecker();
  const inside = (node: ts.Node) => node.getSourceFile().fileName.startsWith(ROOT);
  const lineOf = (node: ts.Node) => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

  function declarationOf(node: ts.Node): ts.Declaration | undefined {
    let symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  function refOf(expression: ts.Expression): SchemaRef {
    const name = expression.getText().replace(/\s+/gu, '');
    const declaration = ts.isIdentifier(expression) ? declarationOf(expression) : undefined;
    const node = declaration ?? expression;
    return { id: `${node.getSourceFile().fileName}:${node.pos}`, name };
  }

  function textOf(node: ts.Expression): string | undefined {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        const value = textOf(span.expression);
        if (value === undefined) return undefined;
        text += value + span.literal.text;
      }
      return text;
    }
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? textOf(declaration.initializer) : undefined;
    }
    return undefined;
  }

  /** O que o manipulador (e o que ele chama passando o `request`) confere com `.parse`. */
  function parsedBy(handler: ts.Expression): { query: SchemaRef[]; params: SchemaRef[] } {
    const query = new Map<string, SchemaRef>();
    const params = new Map<string, SchemaRef>();
    const seen = new Set<ts.Node>();

    function visit(node: ts.Node, depth: number): void {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        let schema: ts.Expression | undefined;
        let input: ts.Expression | undefined;
        if (ts.isPropertyAccessExpression(callee) && (callee.name.text === 'parse' || callee.name.text === 'safeParse')) {
          schema = callee.expression;
          input = node.arguments[0];
        } else if (ts.isIdentifier(callee) && callee.text === 'parse' && node.arguments.length === 2) {
          schema = node.arguments[0];
          input = node.arguments[1];
        }
        const text = input?.getText() ?? '';
        if (schema && /request\.query|queryObject\(request\)/u.test(text)) query.set(refOf(schema).id, refOf(schema));
        if (schema && /request\.params/u.test(text)) params.set(refOf(schema).id, refOf(schema));
        if (depth < 5 && node.arguments.some((argument) => /^(request|req)$/u.test(argument.getText()))) {
          const name = ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : undefined;
          const declaration = name && declarationOf(name);
          if (declaration) follow(declaration, depth + 1);
        }
      }
      ts.forEachChild(node, (child) => visit(child, depth));
    }

    function follow(declaration: ts.Node, depth: number): void {
      if (seen.has(declaration) || !inside(declaration)) return;
      seen.add(declaration);
      if (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) {
        const value = declaration.initializer;
        if (!value) return;
        if (ts.isIdentifier(value)) {
          const next = declarationOf(value);
          if (next) follow(next, depth);
          return;
        }
        visit(value, depth);
        return;
      }
      visit(declaration, depth);
    }

    if (ts.isIdentifier(handler) || ts.isPropertyAccessExpression(handler)) {
      const declaration = declarationOf(ts.isIdentifier(handler) ? handler : handler.name);
      if (declaration) follow(declaration, 1);
    } else {
      visit(handler, 0);
      if (ts.isCallExpression(handler)) {
        const name = ts.isIdentifier(handler.expression) ? handler.expression : ts.isPropertyAccessExpression(handler.expression) ? handler.expression.name : undefined;
        const declaration = name && declarationOf(name);
        if (declaration) follow(declaration, 1);
      }
    }
    return { query: [...query.values()], params: [...params.values()] };
  }

  function documentedBy(options: ts.Expression | undefined): GetRoute['documented'] {
    const found: { query?: SchemaRef; params?: SchemaRef; noFilters: boolean } = { noFilters: false };
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const [schema] = node.arguments;
        if (node.expression.text === 'documentQuery' && schema) found.query = refOf(schema);
        if (node.expression.text === 'documentParams' && schema) found.params = refOf(schema);
        if (node.expression.text === 'semFiltros') found.noFilters = true;
      }
      ts.forEachChild(node, visit);
    }
    if (options) visit(options);
    return found;
  }

  const routes: GetRoute[] = [];
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(ROOT)) continue;
    const walk = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'get'
        && node.arguments.length >= 2 && /^(app|scoped|server|instance|fastify)$/u.test(node.expression.expression.getText())) {
        const [first] = node.arguments;
        const path = textOf(first!);
        routes.push({
          file: source.fileName.slice(ROOT.length),
          line: lineOf(node),
          ...(path === undefined ? {} : { path }),
          documented: documentedBy(node.arguments.length > 2 ? node.arguments[1] : undefined),
          parsed: parsedBy(node.arguments[node.arguments.length - 1]!),
        });
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  return routes;
}
