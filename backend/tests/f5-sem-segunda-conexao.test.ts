import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type typescript from 'typescript';
import { describe, expect, it } from 'vitest';

// Mesmo carregamento de `tenant-mutation-inventory.test.ts` (sem passar o compilador pelo transformador do vite).
const ts = createRequire(import.meta.url)('typescript') as typeof typescript;

/*
 * F5-A5 (regra global "uma conexão por operação"; lição M-1 da F4, FIX-O17): nenhuma segunda conexão com transação
 * aberta. Varre os domínios da F5 e falha se achar a própria conexão (pool) usada onde já há transação aberta.
 * FIX-F5-O0 item 6: endurecido (não isenta mais `this.database` nem `tx?` sem teste de nulidade; reconhece os nomes e
 * tipos usados no repositório).
 *
 * Leitura pela árvore sintática do TypeScript (não por regex), olhando TODAS as funções que envolvem o ponto.
 *
 * Nomes e tipos levantados no repositório (Grep em backend/api/src, FIX-F5-O0):
 * - parâmetros de transação: `tx: Tx` (~1150), `tx: DatabaseTransaction` (~750), `transaction: DatabaseTransaction` (45),
 *   `db: ScopedDatabaseClient` (12), `db: DatabaseTransaction`, `trx`, `savepoint`, `inner`, `registeredTx`;
 * - tipos de transação: `Tx`, `DatabaseTransaction`, `ScopedDatabaseClient` (= DatabaseClient | DatabaseTransaction),
 *   `ScopedTx`, `TaggedTx`, `MemoryTx`, `InMemory…Tx`, `…Transaction` (InMemorySalesTransaction etc.), `PoolClient` (pg);
 *   `DatabaseClient` sozinho é o cliente do POOL (não é transação) e não conta;
 * - a própria conexão (pool): `this.database` (247 `this.database.withTenantScope`), `this.db`, `this.pool`,
 *   `this.dbClient`, `this.options.database`, `this.deps.database`, a variável `pool`; abrir transação:
 *   `withTenantScope(`, `<porta>.transaction(scope, callback)` (`this.backend`, `this.deps.backend`, `this.store`,
 *   `this.repository`, `this.core`…), `pool.connect()`.
 *
 * Regras:
 * - "recebe a transação" = algum parâmetro OBRIGATÓRIO se chama `tx`/`db`/`trx`/`transaction`; ou o tipo dele É de
 *   transação (sozinho ou numa união; argumento de tipo genérico como `Porta<DatabaseTransaction>` não conta); ou o tipo
 *   é um objeto (literal, interseção ou tipo declarado NO MESMO arquivo) com campo `tx`/`db`/`trx`/`transaction` ou campo
 *   de tipo de transação; ou o parâmetro é desestruturado com um desses nomes. O callback de `withTenantScope(...)` e o de
 *   `<x>.transaction(...)` também contam.
 * - Dentro de função que recebe a transação, NUNCA se isenta: `this.database` (`this.database-com-tx`), `this.db`/
 *   `this.pool`/`this.dbClient`/`this.<campo>.database|db|pool` (`conexao-propria-com-tx`), a variável `pool`
 *   (`pool-com-tx`), `withTenantScope(` (`withTenantScope-aninhado` / `withTenantScope-com-tx`) e `.transaction(callback)`
 *   ou `pool.connect()` em outra coisa que não a própria transação (`transacao-aninhada`; `tx.transaction(...)` é savepoint
 *   na mesma conexão e não conta).
 * - Transação OPCIONAL (`tx?:`, `tx: Tx | undefined`, ou com valor padrão) só é aceita quando a própria conexão aparece
 *   APENAS no ramo em que a transação é nula, com teste explícito da MESMA variável: `if (!tx)`, `if (tx === undefined)`,
 *   `if (tx == null)`, o `else` de `if (tx)`/`if (tx !== undefined)`, `tx ?? …`, `tx || …`, `tx ? … : <aqui>`, ou depois de
 *   um `if (tx) { …; return }` (retorno/lançamento antecipado). Fora disso: `tx-opcional-fora-do-ramo-nulo`.
 * Limites conhecidos: tipo de parâmetro importado de outro arquivo só é reconhecido pelo nome do tipo ou do parâmetro, não
 * pelos campos; transação opcional dentro de um objeto (`options?: { tx?: Tx }`) não é vista; e o detector não vê quem
 * chama uma função de `tx` opcional sem passar a transação que tem aberta (isso fica para a revisão e para os testes de
 * integração com pool pequeno).
 */

type Rule =
  | 'withTenantScope-aninhado'
  | 'withTenantScope-com-tx'
  | 'this.database-com-tx'
  | 'conexao-propria-com-tx'
  | 'pool-com-tx'
  | 'transacao-aninhada'
  | 'tx-opcional-fora-do-ramo-nulo';
type Violation = { file: string; line: number; rule: Rule; text: string };

const TRANSACTION_NAMES = new Set(['tx', 'db', 'trx', 'transaction']);
const TRANSACTION_TYPE_NAME = /^(?:Tx|\w+Tx|\w*Transaction|ScopedDatabaseClient|PoolClient)$/u;
const OWN_CONNECTION_FIELDS = new Set(['db', 'pool', 'dbClient']);
const NESTED_CONNECTION_FIELDS = new Set(['database', 'db', 'pool']);

/**
 * O tipo É uma transação (`Tx`, `DatabaseTransaction`, `DatabaseClient | DatabaseTransaction`)? Argumento de tipo
 * genérico NÃO conta: `ReceivablesPort<DatabaseTransaction>` é uma porta, não uma transação aberta.
 */
function isTransactionType(type: typescript.TypeNode, source: typescript.SourceFile): boolean {
  if (ts.isTypeReferenceNode(type)) return TRANSACTION_TYPE_NAME.test(type.typeName.getText(source).split('.').pop()!);
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return type.types.some((part) => isTransactionType(part, source));
  if (ts.isParenthesizedTypeNode(type)) return isTransactionType(type.type, source);
  return false;
}

function unionAcceptsNothing(type: typescript.TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isParenthesizedTypeNode(type)) return unionAcceptsNothing(type.type);
  if (!ts.isUnionTypeNode(type)) return false;
  return type.types.some((part) => part.kind === ts.SyntaxKind.UndefinedKeyword
    || (ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword));
}

type FunctionNode =
  | typescript.ArrowFunction
  | typescript.FunctionExpression
  | typescript.FunctionDeclaration
  | typescript.MethodDeclaration
  | typescript.ConstructorDeclaration
  | typescript.GetAccessorDeclaration
  | typescript.SetAccessorDeclaration;

function isFunctionNode(node: typescript.Node): node is FunctionNode {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)
    || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node);
}

function isWithTenantScopeCall(node: typescript.Node): node is typescript.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  return (ts.isIdentifier(callee) && callee.text === 'withTenantScope')
    || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'withTenantScope');
}

/** `<x>.transaction(…, callback)` em algo que NÃO é a própria transação (`tx.transaction(...)` é savepoint). */
function isTransactionOpeningCall(node: typescript.Node): node is typescript.CallExpression {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const receiver = node.expression.expression;
  if (ts.isIdentifier(receiver) && TRANSACTION_NAMES.has(receiver.text)) return false;
  const method = node.expression.name.text;
  if (method === 'transaction') return node.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
  if (method === 'connect') return /(?:^|\.)pool$/u.test(receiver.getText());
  return false;
}

function isScopeCallback(fn: FunctionNode): boolean {
  const parent = fn.parent;
  return (isWithTenantScopeCall(parent) || isTransactionOpeningCall(parent)) && parent.arguments.some((argument) => argument === fn);
}

function propertyName(name: typescript.PropertyName | typescript.BindingName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

function memberCarriesTransaction(member: typescript.TypeElement, source: typescript.SourceFile): boolean {
  if (!ts.isPropertySignature(member)) return false;
  const name = propertyName(member.name);
  return (name !== undefined && TRANSACTION_NAMES.has(name))
    || (member.type !== undefined && isTransactionType(member.type, source));
}

/** Nomes de tipos declarados no arquivo que carregam a transação num campo (`type X = A & { db: Tx }`, `interface Y { tx: … }`). */
function localTransactionalTypes(source: typescript.SourceFile): Set<string> {
  const names = new Set<string>();
  let changed = true;
  // Ponto fixo: um tipo que referencia outro tipo transacional do arquivo também é transacional.
  while (changed) {
    changed = false;
    for (const statement of source.statements) {
      if (ts.isInterfaceDeclaration(statement) && !names.has(statement.name.text)) {
        const inherits = (statement.heritageClauses ?? []).some((clause) => clause.types.some((type) => names.has(type.expression.getText(source))));
        if (inherits || statement.members.some((member) => memberCarriesTransaction(member, source))) {
          names.add(statement.name.text);
          changed = true;
        }
      } else if (ts.isTypeAliasDeclaration(statement) && !names.has(statement.name.text)) {
        if (typeCarriesTransaction(statement.type, source, names)) {
          names.add(statement.name.text);
          changed = true;
        }
      }
    }
  }
  return names;
}

function typeCarriesTransaction(type: typescript.TypeNode, source: typescript.SourceFile, localTypes: ReadonlySet<string>): boolean {
  if (ts.isTypeLiteralNode(type)) return type.members.some((member) => memberCarriesTransaction(member, source));
  if (ts.isIntersectionTypeNode(type) || ts.isUnionTypeNode(type)) {
    return type.types.some((part) => typeCarriesTransaction(part, source, localTypes));
  }
  if (ts.isParenthesizedTypeNode(type)) return typeCarriesTransaction(type.type, source, localTypes);
  if (ts.isTypeReferenceNode(type)) return localTypes.has(type.typeName.getText(source));
  return false;
}

/** O parâmetro é a própria transação (pelo nome ou pelo tipo)? */
function isTransactionParameter(parameter: typescript.ParameterDeclaration, source: typescript.SourceFile): boolean {
  if (ts.isIdentifier(parameter.name) && TRANSACTION_NAMES.has(parameter.name.text)) return true;
  return parameter.type !== undefined && isTransactionType(parameter.type, source);
}

/**
 * Transação que pode faltar: `tx?:`, `tx: Tx | undefined`, com valor padrão, ou SEM tipo escrito (o tipo vem do contrato,
 * ex.: método de objeto que implementa uma porta com `tx?`): nos quatro casos vale a regra do ramo nulo.
 */
function isOptionalParameter(parameter: typescript.ParameterDeclaration): boolean {
  return parameter.questionToken !== undefined || parameter.initializer !== undefined || parameter.type === undefined
    || unionAcceptsNothing(parameter.type);
}

function receivesRequiredTransaction(fn: FunctionNode, source: typescript.SourceFile, localTypes: ReadonlySet<string>): boolean {
  return fn.parameters.some((parameter) => {
    if (isOptionalParameter(parameter) && isTransactionParameter(parameter, source)) return false;
    if (isTransactionParameter(parameter, source)) return true;
    if (ts.isObjectBindingPattern(parameter.name)) {
      const destructured = parameter.name.elements.some((element) => {
        const name = propertyName(element.propertyName) ?? propertyName(element.name);
        return name !== undefined && TRANSACTION_NAMES.has(name);
      });
      if (destructured) return true;
    }
    return parameter.type !== undefined && typeCarriesTransaction(parameter.type, source, localTypes);
  });
}

/** Nomes dos parâmetros de transação OPCIONAIS da função (`tx?:`, `tx: Tx | undefined`, `tx = …`). */
function optionalTransactionNames(fn: FunctionNode, source: typescript.SourceFile): string[] {
  return fn.parameters
    .filter((parameter) => ts.isIdentifier(parameter.name) && isOptionalParameter(parameter) && isTransactionParameter(parameter, source))
    .map((parameter) => (parameter.name as typescript.Identifier).text);
}

function stripParentheses(expression: typescript.Expression): typescript.Expression {
  return ts.isParenthesizedExpression(expression) ? stripParentheses(expression.expression) : expression;
}

const isNothing = (expression: typescript.Expression): boolean => expression.kind === ts.SyntaxKind.NullKeyword
  || (ts.isIdentifier(expression) && expression.text === 'undefined');

/** `cond` é verdadeiro EXATAMENTE quando a transação `name` existe (`tx`, `tx !== undefined`, `tx != null`, `!!tx`)? */
function testsPresent(cond: typescript.Expression, name: string): boolean {
  const expression = stripParentheses(cond);
  if (ts.isIdentifier(expression)) return expression.text === name;
  if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken) return testsAbsent(expression.operand, name);
  if (ts.isBinaryExpression(expression)) {
    const operator = expression.operatorToken.kind;
    const different = operator === ts.SyntaxKind.ExclamationEqualsEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsToken;
    return different && comparesWithNothing(expression, name);
  }
  return false;
}

/** `cond` é verdadeiro EXATAMENTE quando a transação `name` é nula (`!tx`, `tx === undefined`, `tx == null`)? */
function testsAbsent(cond: typescript.Expression, name: string): boolean {
  const expression = stripParentheses(cond);
  if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken) return testsPresent(expression.operand, name);
  if (ts.isBinaryExpression(expression)) {
    const operator = expression.operatorToken.kind;
    const equal = operator === ts.SyntaxKind.EqualsEqualsEqualsToken || operator === ts.SyntaxKind.EqualsEqualsToken;
    return equal && comparesWithNothing(expression, name);
  }
  return false;
}

function comparesWithNothing(expression: typescript.BinaryExpression, name: string): boolean {
  const left = stripParentheses(expression.left);
  const right = stripParentheses(expression.right);
  return (ts.isIdentifier(left) && left.text === name && isNothing(right)) || (ts.isIdentifier(right) && right.text === name && isNothing(left));
}

/** O comando sempre sai (return/throw, ou bloco que termina em return/throw)? */
function alwaysExits(statement: typescript.Statement): boolean {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
  if (ts.isBlock(statement)) {
    const last = statement.statements[statement.statements.length - 1];
    return last !== undefined && alwaysExits(last);
  }
  return false;
}

/** O ponto está no ramo em que a transação `name` é nula, dentro da função `fn`? */
function isInAbsentBranch(node: typescript.Node, fn: FunctionNode, name: string): boolean {
  let child: typescript.Node = node;
  let parent: typescript.Node | undefined = node.parent;
  while (parent && parent !== fn) {
    if (ts.isIfStatement(parent)) {
      if (child === parent.thenStatement && testsAbsent(parent.expression, name)) return true;
      if (child === parent.elseStatement && testsPresent(parent.expression, name)) return true;
    } else if (ts.isConditionalExpression(parent)) {
      if (child === parent.whenTrue && testsAbsent(parent.condition, name)) return true;
      if (child === parent.whenFalse && testsPresent(parent.condition, name)) return true;
    } else if (ts.isBinaryExpression(parent) && child === parent.right) {
      const operator = parent.operatorToken.kind;
      if ((operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken) && testsPresent(parent.left, name)) return true;
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken && testsAbsent(parent.left, name)) return true;
    } else if (ts.isBlock(parent)) {
      const index = parent.statements.indexOf(child as typescript.Statement);
      const exitedWhenPresent = parent.statements.slice(0, Math.max(0, index)).some((statement) => ts.isIfStatement(statement)
        && statement.elseStatement === undefined && testsPresent(statement.expression, name) && alwaysExits(statement.thenStatement));
      if (exitedWhenPresent) return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

type ConnectionUse = 'this.database' | 'propria' | 'pool' | 'withTenantScope' | 'abre-transacao';

/** O nó usa a própria conexão (pool) ou abre transação? */
function connectionUse(node: typescript.Node): ConnectionUse | undefined {
  if (isWithTenantScopeCall(node)) return 'withTenantScope';
  if (isTransactionOpeningCall(node)) return 'abre-transacao';
  if (ts.isPropertyAccessExpression(node)) {
    if (node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      if (node.name.text === 'database') return 'this.database';
      if (OWN_CONNECTION_FIELDS.has(node.name.text)) return 'propria';
    }
    if (ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      && NESTED_CONNECTION_FIELDS.has(node.name.text)) return 'propria';
    if (ts.isIdentifier(node.expression) && node.expression.text === 'pool') return 'pool';
  }
  return undefined;
}

function findSecondConnectionViolations(sourceText: string, file: string): Violation[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const localTypes = localTransactionalTypes(source);
  const violations: Violation[] = [];
  const seen = new Set<string>();
  const enclosing: FunctionNode[] = [];

  const report = (node: typescript.Node, rule: Rule): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    const key = `${line}:${rule}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ file, line: line + 1, rule, text: node.getText(source).split('\n')[0]!.slice(0, 120) });
  };

  const check = (node: typescript.Node, use: ConnectionUse): void => {
    const insideCallback = enclosing.some(isScopeCallback);
    const insideTransaction = insideCallback || enclosing.some((fn) => receivesRequiredTransaction(fn, source, localTypes));
    if (insideTransaction) {
      if (use === 'withTenantScope') report(node, insideCallback ? 'withTenantScope-aninhado' : 'withTenantScope-com-tx');
      else if (use === 'this.database') report(node, 'this.database-com-tx');
      else if (use === 'propria') report(node, 'conexao-propria-com-tx');
      else if (use === 'pool') report(node, 'pool-com-tx');
      else report(node, 'transacao-aninhada');
      return;
    }
    const outsideAbsentBranch = enclosing.some((fn) => {
      const names = optionalTransactionNames(fn, source);
      return names.length > 0 && !names.some((name) => isInAbsentBranch(node, fn, name));
    });
    if (outsideAbsentBranch) report(node, 'tx-opcional-fora-do-ramo-nulo');
  };

  const visit = (node: typescript.Node): void => {
    const use = connectionUse(node);
    if (use) check(node, use);
    if (isFunctionNode(node)) {
      enclosing.push(node);
      ts.forEachChild(node, visit);
      enclosing.pop();
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

const API_SRC = fileURLToPath(new URL('../api/src/', import.meta.url));
// F6-A3: `reports` entra na varredura (regra global da F6 "uma conexão por execução de relatório").
const F5_DOMAINS = ['inventory', 'purchases', 'service-orders', 'appointments', 'pos', 'card-reconciliation', 'reports'];

function listTypeScriptFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files.push(...listTypeScriptFiles(path));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

describe('f5-sem-segunda-conexao: o detector acha o que deve', () => {
  it('withTenantScope aninhado dentro do callback de outro withTenantScope', () => {
    const source = `
      class Service {
        async run(scope: Scope) {
          return this.database.withTenantScope(scope, async (db) => {
            await this.database.withTenantScope(scope, async (inner) => inner.execute());
            return db;
          });
        }
      }`;
    const rules = findSecondConnectionViolations(source, 'sintetico.ts').map((violation) => violation.rule);
    expect(rules).toContain('withTenantScope-aninhado');
    expect(rules).toContain('this.database-com-tx');
  });

  it('withTenantScope chamado de função que recebe a transação (tx)', () => {
    const source = `
      export async function write(tx: Tx, database: DatabaseService, scope: Scope) {
        await tx.execute(sql\`select 1\`);
        return database.withTenantScope(scope, async (other) => other.execute(sql\`select 2\`));
      }`;
    const violations = findSecondConnectionViolations(source, 'sintetico.ts');
    expect(violations.map((violation) => violation.rule)).toEqual(['withTenantScope-com-tx']);
    expect(violations[0]!.line).toBe(4);
  });

  it('this.database em método que recebe a transação (pelo tipo, qualquer nome)', () => {
    const source = `
      class Repository {
        async save(connection: DatabaseTransaction, input: Input) {
          await connection.insert(table).values(input);
          return this.database.read(input);
        }
      }`;
    expect(findSecondConnectionViolations(source, 'sintetico.ts').map((violation) => violation.rule)).toEqual(['this.database-com-tx']);
  });

  it('this.database em método cujo parâmetro carrega a transação num campo (db/tx), tipo declarado no arquivo', () => {
    const source = `
      type StockInput = Scope & { db: Tx; items: Item[] };
      interface OtherInput { tx: DatabaseTransaction }
      class Service {
        async apply(input: StockInput) { return this.database.read(input); }
        async other(input: OtherInput) { return this.database.read(input); }
        async inline(input: Scope & { db: Tx }) { return this.database.read(input); }
        async destructured({ tx }: { tx: Tx }) { return this.database.read(tx); }
      }`;
    expect(findSecondConnectionViolations(source, 'sintetico.ts').map((violation) => violation.rule)).toEqual([
      'this.database-com-tx',
      'this.database-com-tx',
      'this.database-com-tx',
      'this.database-com-tx',
    ]);
  });

  it('tx opcional ("usa a de quem chamou ou abre a própria") não é acusado; o mesmo corpo com tx obrigatório é', () => {
    const optional = `
      class Port {
        async get(scope: Scope, id: string, tx?: DatabaseTransaction) {
          if (tx) return this.read(tx, scope, id);
          return this.database.withTenantScope(scope, (scoped) => this.read(scoped, scope, id));
        }
      }`;
    expect(findSecondConnectionViolations(optional, 'sintetico.ts')).toEqual([]);
    const required = optional.replace('tx?: DatabaseTransaction', 'tx: DatabaseTransaction');
    expect(findSecondConnectionViolations(required, 'sintetico.ts').map((violation) => violation.rule)).toEqual([
      'withTenantScope-com-tx',
      'this.database-com-tx',
    ]);
  });

  it('porta tipada pela transação (argumento genérico) não é transação aberta', () => {
    const source = `
      export function wrap(real: ReceivablesPort<DatabaseTransaction>, database: DatabaseService) {
        return { read: (scope: Scope) => database.withTenantScope(scope, (db) => real.read(db)) };
      }`;
    expect(findSecondConnectionViolations(source, 'sintetico.ts')).toEqual([]);
  });

  it('não acusa o padrão certo: preparar fora (uma conexão de leitura), conferir e escrever dentro, ajudante recebendo tx', () => {
    const source = `
      class Service {
        async run(scope: Scope) {
          const prepared = await this.database.withTenantScope(scope, async (db) => loadCatalog(db));
          return this.database.withTenantScope(scope, async (db) => {
            await lockStock(db, scope);
            return persist(db, prepared);
          });
        }
      }
      async function persist(tx: Tx, prepared: Prepared) { return tx.insert(movements).values(prepared); }
      async function loadCatalog(db: Tx) { return db.select().from(catalog); }`;
    expect(findSecondConnectionViolations(source, 'sintetico.ts')).toEqual([]);
  });
});

/*
 * FIX-F5-O0 item 6: o detector endurecido. Casos VERMELHOS (o detector da A5 não acusava) e VERDES (padrão aceito).
 */
describe('f5-sem-segunda-conexao: detector endurecido (FIX-F5-O0)', () => {
  const rulesOf = (source: string): string[] => findSecondConnectionViolations(source, 'sintetico.ts').map((violation) => violation.rule);

  it('vermelho: this.db, this.pool, this.options.database e this.deps.database em função que recebe a transação', () => {
    const source = `
      class Repository {
        async a(tx: Tx) { await tx.insert(table); return this.db.select().from(table); }
        async b(tx: Tx) { return this.pool.query('select 1'); }
        async c(tx: Tx) { return this.options.database.withTenantScope(scope, (other) => other.select()); }
        async d(tx: Tx) { return this.deps.database.read(); }
      }`;
    const rules = rulesOf(source);
    expect(rules.filter((rule) => rule === 'conexao-propria-com-tx')).toHaveLength(4);
    expect(rules).toContain('withTenantScope-com-tx');
  });

  it('vermelho: pool (variável) usado em função que recebe a transação', () => {
    const source = `
      export async function write(tx: DatabaseTransaction, pool: Pool) {
        await tx.execute(sql\`select 1\`);
        return pool.query('select 2');
      }`;
    expect(rulesOf(source)).toEqual(['pool-com-tx']);
  });

  it('vermelho: transação aberta dentro de outra (.transaction aninhado e withTenantScope dentro do callback de .transaction)', () => {
    const nestedTransaction = `
      class Service {
        async run(scope: Scope) {
          return this.backend.transaction(scope, async (outer) => {
            await this.backend.transaction(scope, async (inner) => inner.save());
            return outer;
          });
        }
      }`;
    expect(rulesOf(nestedTransaction)).toEqual(['transacao-aninhada']);
    const scopeInsideTransaction = `
      class Service {
        async run(scope: Scope) {
          return this.store.transaction(scope, async (t) => this.database.withTenantScope(scope, (db) => db.select()));
        }
      }`;
    const rules = rulesOf(scopeInsideTransaction);
    expect(rules).toContain('withTenantScope-aninhado');
    expect(rules).toContain('this.database-com-tx');
  });

  it('vermelho: tx opcional com a própria conexão FORA do ramo em que tx é nulo', () => {
    const source = `
      class Port {
        async get(scope: Scope, tx?: DatabaseTransaction) {
          const rows = await this.database.withTenantScope(scope, (db) => db.select().from(table));
          if (tx) await tx.insert(copy).values(rows);
          return rows;
        }
      }`;
    expect(rulesOf(source)).toEqual(['tx-opcional-fora-do-ramo-nulo']);
  });

  it('vermelho: tx opcional sem nenhum teste de nulidade (também `Tx | undefined` e valor padrão)', () => {
    const optional = `
      class Port {
        async get(scope: Scope, tx?: Tx) { return this.database.withTenantScope(scope, (db) => read(db)); }
      }`;
    expect(rulesOf(optional)).toEqual(['tx-opcional-fora-do-ramo-nulo']);
    expect(rulesOf(optional.replace('tx?: Tx', 'tx: Tx | undefined'))).toEqual(['tx-opcional-fora-do-ramo-nulo']);
    expect(rulesOf(optional.replace('tx?: Tx', 'tx: Tx = defaultTx'))).toEqual(['tx-opcional-fora-do-ramo-nulo']);
    // Testar OUTRA variável não vale como teste de nulidade da transação.
    const wrongTest = `
      class Port {
        async get(scope: Scope, id?: string, tx?: Tx) {
          if (!id) return this.database.withTenantScope(scope, (db) => read(db));
          return read(tx);
        }
      }`;
    expect(rulesOf(wrongTest)).toEqual(['tx-opcional-fora-do-ramo-nulo']);
  });

  it('vermelho: nome de parâmetro `transaction` (sem tipo) e tipos ScopedDatabaseClient e PoolClient', () => {
    const source = `
      class Repository {
        async a(transaction: Executor, input: Input) { return this.database.read(input); }
        async b(trx: Runner, input: Input) { return this.database.read(input); }
        async c(connection: ScopedDatabaseClient, input: Input) { return this.database.read(input); }
        async d(connection: PoolClient, input: Input) { return this.database.read(input); }
      }`;
    expect(rulesOf(source)).toEqual(['this.database-com-tx', 'this.database-com-tx', 'this.database-com-tx', 'this.database-com-tx']);
    // Sem tipo escrito (o tipo vem do contrato): pode faltar, então só vale no ramo nulo — e aqui não há teste nenhum.
    const untyped = `
      const port = {
        async read(scope: Scope, transaction) { return this.database.withTenantScope(scope, (db) => db.select()); },
      };`;
    expect(rulesOf(untyped)).toEqual(['tx-opcional-fora-do-ramo-nulo']);
  });

  it('verde: tx opcional com teste de nulidade explícito (if (!tx), === undefined, ??, ternário, retorno antecipado)', () => {
    const source = `
      class Port {
        async a(scope: Scope, tx?: DatabaseTransaction) {
          if (!tx) return this.database.withTenantScope(scope, (db) => this.a(scope, db));
          return read(tx);
        }
        async b(scope: Scope, tx?: Tx) {
          if (tx === undefined) {
            return this.database.withTenantScope(scope, (db) => read(db));
          }
          return read(tx);
        }
        async c(scope: Scope, tx?: Tx) {
          const connection = tx ?? this.db;
          return read(connection);
        }
        async d(scope: Scope, tx?: Tx) {
          return tx ? read(tx) : this.database.withTenantScope(scope, (db) => read(db));
        }
        async e(scope: Scope, tx: Tx | undefined) {
          if (tx !== undefined) {
            await read(tx);
            return;
          }
          await this.database.withTenantScope(scope, (db) => read(db));
        }
        async f(scope: Scope, tx?: Tx) {
          if (tx != null) throw new Error('não');
          else return this.database.withTenantScope(scope, (db) => read(db));
        }
      }`;
    expect(findSecondConnectionViolations(source, 'sintetico.ts')).toEqual([]);
    // Método de objeto que implementa a porta (tx sem tipo escrito) com o ternário: aceito.
    const contract = `
      export function view(database: DatabaseService) {
        return { async documentsForSale(scope, saleId, tx) { return tx ? read(tx, saleId) : database.withTenantScope(scope, (own) => read(own, saleId)); } };
      }`;
    expect(findSecondConnectionViolations(contract, 'sintetico.ts')).toEqual([]);
  });

  it('verde: savepoint na própria transação (tx.transaction) não é segunda conexão', () => {
    const source = `
      export async function write(tx: Tx) {
        return tx.transaction(async (savepoint) => savepoint.insert(table));
      }`;
    expect(findSecondConnectionViolations(source, 'sintetico.ts')).toEqual([]);
  });
});

describe('f5-sem-segunda-conexao: domínios da F5', () => {
  /*
   * Exceções explícitas (arquivo + regra + quantas ocorrências + motivo + tarefa da F5 que corrige). VAZIA na A5 e no
   * FIX-F5-O0: o detector endurecido não acusou nenhum ponto de inventory/, purchases/, service-orders/, appointments/,
   * pos/ nem card-reconciliation/ (inclusive os arquivos das tarefas B1/C1/D1/E1 em andamento na varredura de 13/12).
   * Qualquer entrada nova precisa de motivo escrito, da tarefa que vai corrigir e de aprovação do coordenador no
   * relatório da tarefa que a acrescentar. A contagem é exata: exceção a mais, a menos ou que sobrou falha o teste.
   */
  const EXCEPTIONS: ReadonlyArray<{ file: string; rule: Rule; occurrences: number; reason: string; fixedBy: string }> = [];

  const scan = (): Violation[] => F5_DOMAINS
    .flatMap((domain) => listTypeScriptFiles(join(API_SRC, domain)))
    .flatMap((path) => {
      const file = relative(API_SRC, path).replaceAll('\\', '/');
      return findSecondConnectionViolations(readFileSync(path, 'utf8'), file);
    });

  it('nenhuma segunda conexão com transação aberta em inventory/, purchases/, service-orders/, appointments/, pos/, card-reconciliation/ e reports/', () => {
    const files = F5_DOMAINS.flatMap((domain) => listTypeScriptFiles(join(API_SRC, domain)));
    // inventory/ e pos/ já existem (F2/F4): a varredura tem de ler arquivo de verdade, senão o teste não vigia nada.
    expect(files.length).toBeGreaterThan(0);
    const violations = scan()
      .filter((violation) => !EXCEPTIONS.some((exception) => exception.file === violation.file && exception.rule === violation.rule));
    expect(violations).toEqual([]);
  });

  it('cada exceção ainda é necessária, com a contagem exata, motivo e tarefa que corrige', () => {
    const violations = scan();
    for (const exception of EXCEPTIONS) {
      const found = violations.filter((violation) => violation.file === exception.file && violation.rule === exception.rule).length;
      expect(found, `${exception.file} ${exception.rule}`).toBe(exception.occurrences);
      expect(exception.reason.trim().length).toBeGreaterThan(20);
      expect(exception.fixedBy).toMatch(/^F5-[A-L]\d+/u);
    }
  });

  it('a lista de exceções está vazia (A5 e FIX-F5-O0)', () => {
    expect(EXCEPTIONS).toEqual([]);
  });
});
