import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type typescript from 'typescript';
import { describe, expect, it } from 'vitest';

// Mesmo carregamento de `f5-sem-segunda-conexao.test.ts` (sem passar o compilador pelo transformador do vite).
const ts = createRequire(import.meta.url)('typescript') as typeof typescript;

/*
 * F6-A3 (REQ-F6-056; GOAL §5 princípio 7, regra global "Relatório só lê"): nada em `reports/library/**`,
 * `reports/builder/**` e `reports/indicators/**` grava em tabela de domínio. As únicas escritas da F6 ficam nas tabelas
 * `report_*` e na trilha, FORA destas pastas (engine, export, schedules, views).
 *
 * Leitura pela árvore sintática do TypeScript (comentário não conta). Falha se achar:
 * - em texto (string, template, `sql\`…\``): `INSERT INTO`, `UPDATE ` (maiúsculo, como no plano; pega também
 *   `FOR UPDATE`, que não cabe em leitura), `update <tabela> set`, `DELETE FROM`, `TRUNCATE`, `MERGE INTO`;
 * - chamada `.insert(`, `.update(` ou `.delete(` (Drizzle; também pega `Map.delete`/`hash.update` — o leitor usa outra
 *   forma ou a exceção é escrita abaixo com motivo);
 * - import (estático, dinâmico ou `require`) de serviço de escrita: `ledger.service`, `sales.service`,
 *   `stock-ledger.service`, `issuance`.
 * As pastas ainda não existem na A3 (onda 1): o teste passa e VIGIA as tarefas seguintes (B3, C*, I*).
 */

type Rule = 'sql-de-escrita' | 'chamada-de-escrita' | 'import-de-servico-de-escrita';
type Violation = { file: string; line: number; rule: Rule; text: string };

const WRITE_SQL_PATTERNS: readonly RegExp[] = [
  /\bINSERT\s+INTO\b/iu,
  /\bUPDATE\s/u,
  /\bupdate\s+[\w."]+\s+set\b/iu,
  /\bDELETE\s+FROM\b/iu,
  /\bTRUNCATE\b/iu,
  /\bMERGE\s+INTO\b/iu,
];
const WRITE_METHODS = new Set(['insert', 'update', 'delete']);
const WRITE_SERVICE_IMPORT = /(?:^|[/.-])(?:stock-ledger\.service|ledger\.service|sales\.service|issuance)(?:\.js|\.ts)?(?:$|[/.])/u;

function literalText(node: typescript.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    // As partes fixas do template (o que fica entre `${…}`), juntas por espaço: `INSERT INTO ${tabela}` ainda casa.
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ');
  }
  return undefined;
}

function moduleSpecifierOf(node: typescript.Node): string | undefined {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    return node.moduleSpecifier.text;
  }
  if (ts.isCallExpression(node)) {
    const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
    const [first] = node.arguments;
    if ((isDynamicImport || isRequire) && first && ts.isStringLiteral(first)) return first.text;
  }
  return undefined;
}

function findWriteViolations(sourceText: string, file: string): Violation[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const violations: Violation[] = [];
  const report = (node: typescript.Node, rule: Rule): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push({ file, line: line + 1, rule, text: node.getText(source).split('\n')[0]!.slice(0, 120) });
  };

  const visit = (node: typescript.Node): void => {
    const specifier = moduleSpecifierOf(node);
    if (specifier !== undefined) {
      if (WRITE_SERVICE_IMPORT.test(specifier)) report(node, 'import-de-servico-de-escrita');
      // O especificador já foi conferido: não reler a string como SQL.
      return;
    }
    const text = literalText(node);
    if (text !== undefined && WRITE_SQL_PATTERNS.some((pattern) => pattern.test(text))) report(node, 'sql-de-escrita');
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
      report(node, 'chamada-de-escrita');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

const REPORTS_SRC = fileURLToPath(new URL('../api/src/reports/', import.meta.url));
const READ_ONLY_FOLDERS = ['library', 'builder', 'indicators'];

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

describe('f6-relatorios-so-leem: o detector acha o que deve', () => {
  const rulesOf = (source: string): Rule[] => findWriteViolations(source, 'sintetico.ts').map((violation) => violation.rule);

  it('SQL de escrita em texto e em sql`…` (com interpolação)', () => {
    const source = `
      export async function apagar(tx: Tx, id: string) {
        await tx.execute(sql\`INSERT INTO public.sales_orders (id) VALUES (\${id})\`);
        await tx.execute(sql\`update public.fin_titles set status = 'x' where id = \${id}\`);
        await tx.execute('DELETE FROM public.inventory_stock_movements WHERE id = $1');
        await tx.execute(sql\`select * from public.fin_titles for UPDATE \`);
        await tx.execute(sql\`TRUNCATE public.purchase_orders\`);
      }`;
    expect(rulesOf(source)).toEqual(['sql-de-escrita', 'sql-de-escrita', 'sql-de-escrita', 'sql-de-escrita', 'sql-de-escrita']);
  });

  it('chamadas de escrita do Drizzle (.insert/.update/.delete)', () => {
    const source = `
      export async function escrever(tx: Tx) {
        await tx.insert(salesOrders).values({});
        await tx.update(finTitles).set({ status: 'pago' });
        await tx.delete(stockMovements);
      }`;
    expect(rulesOf(source)).toEqual(['chamada-de-escrita', 'chamada-de-escrita', 'chamada-de-escrita']);
  });

  it('import de serviço de escrita (estático, dinâmico, require e reexportação)', () => {
    const source = `
      import { LedgerService } from '../../finance/ledger/ledger.service.js';
      import { SalesService } from '../../sales/sales.service.js';
      export { StockLedgerService } from '../../inventory/ledger/stock-ledger.service.js';
      const issuance = await import('../../fiscal/issuance/issuance.service.js');
      const other = require('../../fiscal/issuance');`;
    expect(rulesOf(source)).toEqual([
      'import-de-servico-de-escrita',
      'import-de-servico-de-escrita',
      'import-de-servico-de-escrita',
      'import-de-servico-de-escrita',
      'import-de-servico-de-escrita',
    ]);
  });

  it('não acusa leitura, comentário nem texto de produto', () => {
    const source = `
      // Nunca INSERT INTO aqui; DELETE FROM é proibido; o relatório não faz update de nada.
      /* UPDATE fin_titles SET x — só no comentário */
      import { salesReportService } from '../../sales-reports/sales-report.service.js';
      import type { Tx } from '../../database/connection/client.js';
      export async function ler(tx: Tx, from: string) {
        const rows = await tx.select().from(salesOrders).where(eq(salesOrders.companyId, from));
        await tx.execute(sql\`select coalesce(sum(total_cents), 0)::bigint as total from public.sales_orders where issued_on >= \${from}\`);
        return { rows, aviso: 'Atualização em tempo real na consulta.', label: 'Updated at' };
      }`;
    expect(rulesOf(source)).toEqual([]);
  });
});

describe('f6-relatorios-so-leem: reports/library, reports/builder e reports/indicators', () => {
  /*
   * Exceções explícitas (arquivo + regra + quantas ocorrências + motivo + tarefa que a pediu). VAZIA na A3. Entrada nova
   * só com motivo escrito e aprovação do coordenador no relatório da tarefa que a acrescentar. A contagem é exata.
   */
  const EXCEPTIONS: ReadonlyArray<{ file: string; rule: Rule; occurrences: number; reason: string; requestedBy: string }> = [];

  const scan = (): Violation[] => READ_ONLY_FOLDERS
    .flatMap((folder) => listTypeScriptFiles(join(REPORTS_SRC, folder)))
    .flatMap((path) => findWriteViolations(readFileSync(path, 'utf8'), relative(REPORTS_SRC, path).replaceAll('\\', '/')));

  it('nenhuma escrita de domínio nas pastas de leitura dos relatórios', () => {
    const violations = scan()
      .filter((violation) => !EXCEPTIONS.some((exception) => exception.file === violation.file && exception.rule === violation.rule));
    expect(violations).toEqual([]);
  });

  it('cada exceção ainda é necessária, com a contagem exata, motivo e tarefa', () => {
    const violations = scan();
    for (const exception of EXCEPTIONS) {
      const found = violations.filter((violation) => violation.file === exception.file && violation.rule === exception.rule).length;
      expect(found, `${exception.file} ${exception.rule}`).toBe(exception.occurrences);
      expect(exception.reason.trim().length).toBeGreaterThan(20);
      expect(exception.requestedBy).toMatch(/^F6-[A-L]\d+/u);
    }
  });

  it('a lista de exceções está vazia (A3)', () => {
    expect(EXCEPTIONS).toEqual([]);
  });

  it('a varredura aponta para a pasta certa (backend/api/src/reports)', () => {
    expect(relative(fileURLToPath(new URL('../api/src/', import.meta.url)), REPORTS_SRC).replaceAll('\\', '/')).toBe('reports');
  });
});
