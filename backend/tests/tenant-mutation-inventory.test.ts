import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type typescript from 'typescript';

const ts = createRequire(import.meta.url)('typescript') as typeof typescript;

const apiRoot = fileURLToPath(new URL('../api/src/', import.meta.url));

type Mutation = {
  file: string;
  line: number;
  operation: 'update' | 'delete';
  table: string;
  where: string;
};

const capabilityBoundExceptions = new Map<string, { count: number; reason: string }>([
  ['auth/account-flows/account-flow.database-client.ts|authClaimTokens', {
    count: 2,
    reason: 'The globally unique, hashed, single-use claim token is the capability.',
  }],
  ['auth/account-flows/account-flow.database-client.ts|authTeamInvitations', {
    count: 2,
    reason: 'The globally unique, hashed, single-use invitation token is the capability.',
  }],
  ['auth/sessions/session.database-client.ts|authSessions', {
    // F1-FIX3 item 5: +2 (UPDATE condicional da sessão atual e gravação do refresh da nova, dentro
    // da mesma transação da troca de empresa; a inserção reusa insertSessionRows).
    count: 5,
    reason: 'Session UUID mutations are preceded by authenticated ownership or refresh-token validation; the company switch revokes the current session only with its active status and refresh hash, in one transaction.',
  }],
  ['billing/provisioning/provisioning.repository.ts|billingOnboardingRequests', {
    count: 1,
    reason: 'The save path is keyed by the provider checkout session before tenant provisioning exists.',
  }],
  // F0-C4: a limpeza de estados OAuth vencidos saiu do TypeScript para a função SECURITY DEFINER
  // dz23_api.purge_expired_integration_oauth_states (o papel da aplicação não vê outras empresas).
]);

describe('tenant mutation inventory', () => {
  it('scopes every tenant/company mutation or records a narrow capability-bound exception', () => {
    const files = sourceFiles(apiRoot);
    const tenantTables = discoverTenantTables(files);
    const helpers = discoverScopeHelpers(files);
    const mutations = discoverMutations(files, tenantTables);
    const exceptionUsage = new Map<string, number>();
    const unsafe: Mutation[] = [];

    for (const mutation of mutations) {
      if (hasTenantAndCompany(mutation.where) || usesSafeHelper(mutation.where, helpers)) continue;
      const key = `${mutation.file}|${mutation.table}`;
      if (capabilityBoundExceptions.has(key)) {
        exceptionUsage.set(key, (exceptionUsage.get(key) ?? 0) + 1);
        continue;
      }
      unsafe.push(mutation);
    }

    expect(unsafe, formatUnsafe(unsafe)).toEqual([]);
    for (const [key, exception] of capabilityBoundExceptions) {
      expect(exception.reason.length, `${key} needs a documented security rationale`).toBeGreaterThan(20);
      expect(exceptionUsage.get(key) ?? 0, `${key} exception count drifted`).toBe(exception.count);
    }
    // Piso de sanidade da varredura no valor real após a limpeza da F0 (B3–B6): 85 tabelas e 67 mutações;
    // a C4 levou a limpeza de estados OAuth vencidos para uma função SQL (66 mutações).
    // Se cair, a varredura parou de enxergar código ou alguém removeu mutação sem atualizar este piso.
    expect(tenantTables.size).toBeGreaterThanOrEqual(85);
    expect(mutations.length).toBeGreaterThanOrEqual(66);
  }, 60_000);
});

function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function discoverTenantTables(files: string[]): Set<string> {
  const tables = new Set<string>();
  for (const file of files.filter((candidate) => candidate.endsWith('.schema.ts'))) {
    const source = parse(file);
    source.forEachChild((node) => {
      if (!ts.isVariableStatement(node)) return;
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const initializer = declaration.initializer.getText(source);
        if (/tenantId\s*:/u.test(initializer) && /companyId\s*:/u.test(initializer)) {
          tables.add(declaration.name.text);
        }
      }
    });
  }
  return tables;
}

function discoverScopeHelpers(files: string[]): Set<string> {
  const helpers = new Set<string>();
  for (const file of files) {
    const source = parse(file);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        const body = node.body.getText(source);
        if (hasTenantAndCompany(body)) helpers.add(node.name.text);
      }
      // Helpers declarados como `const helper = (...) => ...` também contam.
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        const body = node.initializer.body.getText(source);
        if (hasTenantAndCompany(body)) helpers.add(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return helpers;
}

function discoverMutations(files: string[], tenantTables: Set<string>): Mutation[] {
  const mutations: Mutation[] = [];
  for (const file of files) {
    const source = parse(file);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const operation = node.expression.name.text;
        const table = node.arguments[0];
        if ((operation === 'update' || operation === 'delete') && table && ts.isIdentifier(table) && tenantTables.has(table.text)) {
          const statement = containingStatement(node);
          mutations.push({
            file: relative(apiRoot, file).replaceAll('\\', '/'),
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            operation,
            table: table.text,
            where: whereArguments(statement, source).join('\n'),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return mutations;
}

function containingStatement(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && !ts.isStatement(current)) current = current.parent;
  return current;
}

function whereArguments(node: ts.Node, source: ts.SourceFile): string[] {
  const values: string[] = [];
  const visit = (candidate: ts.Node): void => {
    if (
      ts.isCallExpression(candidate)
      && ts.isPropertyAccessExpression(candidate.expression)
      && candidate.expression.name.text === 'where'
      && candidate.arguments[0]
    ) values.push(candidate.arguments[0].getText(source));
    ts.forEachChild(candidate, visit);
  };
  visit(node);
  return values;
}

function hasTenantAndCompany(value: string): boolean {
  return /tenantId/u.test(value) && /companyId/u.test(value);
}

function usesSafeHelper(value: string, helpers: Set<string>): boolean {
  return [...helpers].some((helper) => new RegExp(`\\b${helper}\\s*\\(`, 'u').test(value));
}

function formatUnsafe(mutations: Mutation[]): string {
  return mutations.map((item) => `${item.file}:${item.line} ${item.operation}(${item.table}) where=${item.where}`).join('\n');
}
