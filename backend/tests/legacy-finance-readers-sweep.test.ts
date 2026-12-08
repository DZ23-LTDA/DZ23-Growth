import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F3-C4: nenhum leitor (nem escritor) do backend usa os recursos do financeiro ANTIGO de
 * `workspace_records` — `finance` (títulos em JSON), `finance-categories` e `finance-cost-centers`.
 * Painel, busca, Sofia, ferramenta de agente, automações, inteligência operacional, demonstração,
 * "pessoa em uso" e anonimizados leem o razão (`fin_documents`/`fin_installments`/`fin_settlements`).
 *
 * A varredura lê `backend/api/src` (menos o próprio domínio de registros, o legado do financeiro
 * — migração e lista dos recursos antigos — e o relatório do que não migrou) procurando os jeitos de
 * alcançar um registro desses recursos: objeto `{ resource: 'x' }`, `eq(workspaceRecords.resource, 'x')`,
 * SQL `resource = 'x'` / `resource IN (...)`, `.resource === 'x'`, `byResource.get('x')`,
 * `workspaceAccessTarget('x', ...)`, `workspace('x')` (fonte de contexto da Sofia),
 * `recordResource: 'x'` (tipo da busca) e listas/mapas tipados como `WorkspaceRecordResource`.
 *
 * `finance` também é nome de MÓDULO, CAPACIDADE de automação, INTENÇÃO da Sofia e etiqueta do OpenAPI;
 * esses usos (`assertEnabled(context, 'finance')`, `requiredCapabilities: ['finance']`, `intent === 'finance'`,
 * `tags = ['finance']`) não alcançam registro e não contam.
 *
 * PENDÊNCIAS DE OUTRAS TAREFAS: arquivos que ainda leem o recurso antigo e pertencem a outra tarefa
 * (o corte C5; a LGPD H1 já limpou a dela). Cada entrada diz o dono. A lista só pode DIMINUIR: entrada cujo arquivo já
 * está limpo faz o teste falhar (tire a entrada), e arquivo sujo fora da lista também.
 */

const LEGACY = ['finance', 'finance-categories', 'finance-cost-centers'] as const;

const SOURCE_ROOT = fileURLToPath(new URL('../api/src/', import.meta.url));

/** Fora da varredura por definição (plano F3-C4): o domínio genérico de registros, o legado do financeiro e o relatório. */
const EXCLUDED_PREFIXES = ['workspace-records/', 'finance/legacy/', 'legacy-migration-report/', 'database/migration/'] as const;
const EXCLUDED_FILES = new Set([
  // Rótulos da trilha para a escrita GENÉRICA de registros (o tipo exige uma chave por recurso); não lê
  // nem grava nada. Sai com o corte (C5), junto das rotas genéricas desses recursos.
  'audit-trail/workspace-record-audit.ts',
]);

/**
 * Arquivo → dono da pendência. Quando a tarefa dona entregar, a entrada sai (o teste avisa).
 * Nenhum arquivo da C4 pode estar aqui.
 */
export const PENDING_OTHER_TASKS: Readonly<Record<string, string>> = Object.freeze({
  'access-control/require-access.ts': 'F3-C5 (corte: as rotas genéricas do recurso antigo respondem 410 antes do acesso)',
  'access-control/route-access-inventory.ts': 'F3-C5 (inventário: as entradas antigas viram "recurso movido")',
  'access-control/workspace-resource-map.ts': 'F3-C5 (mapa do recurso antigo para o recurso de acesso)',
  'access-control/access-profile.store.ts': 'F3-C5 (escopo de centro de custo aceita o id antigo até o corte)',
  'commissions/commission-payables.adapter.ts': 'F3-C5 (adaptador antigo de comissões, removido no corte)',
  'finance/sales-receivables.adapter.ts': 'F3-C5 (adaptador antigo de recebíveis, removido no corte)',
  'finance/sales-finance-refs.ts': 'F3-C5 (refs antigas de venda, removidas no corte)',
  'finance/ledger-finance-refs.ts': 'F3-C5 (C1 aceita os ids antigos de categoria/centro até o corte)',
  'routes/workspace-records/workspace-records.handlers.ts': 'F3-C5 (gate MOVED_RESOURCES nas rotas genéricas)',
});

/** Arquivos que a C4 limpou: nunca podem voltar à lista de pendências. */
const C4_FILES = [
  'dashboard/dashboard.service.ts', 'dashboard/dashboard.types.ts', 'search/search.repository.ts', 'search/search.service.ts',
  'search/search-text.ts', 'operational-intelligence/operational-intelligence.service.ts', 'agent-executions/builtin-agent-tools.ts',
  'ai/sofia/enterprise/sofia-enterprise.service.ts', 'ai/sofia/enterprise/sofia-enterprise.actions.ts',
  'onboarding-missions/demo-data.repository.ts', 'parties/parties.repository.ts', 'automations/automation.scheduler.ts',
  'automations/automation.templates.ts', 'omnichannel/inbox-intelligence.service.ts', 'audit-trail/anonymized-subjects.ts',
  'plugins/public-dashboard.ts', 'plugins/public-developer.ts', 'plugins/public-inbox.ts',
] as const;

type Hit = { file: string; line: number; text: string; resource: string };

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : [];
  });
}

function relativeSource(path: string): string {
  return relative(SOURCE_ROOT, path).split(sep).join('/');
}

function inScope(file: string): boolean {
  return !EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix)) && !EXCLUDED_FILES.has(file);
}

// Os nomes só têm letras e hífen (sem metacaractere de regex fora de classe). O nome não pode
// continuar com letra, hífen ou sublinhado (`'finance_receivables'` é recurso de ACESSO, outro nome).
const quoted = (resource: string) => `['"\`]${resource}['"\`]`;

function lineHits(line: string, resource: string): boolean {
  const literal = quoted(resource);
  const patterns = [
    new RegExp(`workspaceRecords\\.resource\\s*,\\s*${literal}`, 'u'),
    new RegExp(`\\bresource\\s*(=|<>|!=)\\s*'${resource}'`, 'u'),
    new RegExp(`\\bresource\\s+(NOT\\s+)?IN\\s*\\([^)]*'${resource}'`, 'iu'),
    // `grant.resource === 'x'` é concessão de perfil (recurso de acesso), não registro.
    new RegExp(`(?<!\\bgrants?)\\.resource\\s*[!=]==?\\s*${literal}`, 'u'),
    new RegExp(`\\b(byResource|resources)\\.get\\(\\s*${literal}`, 'u'),
    new RegExp(`workspaceAccessTarget\\(\\s*${literal}`, 'u'),
    new RegExp(`\\bworkspace\\(\\s*${literal}\\s*\\)`, 'u'),
    new RegExp(`\\brecordResource\\s*:\\s*${literal}`, 'u'),
    new RegExp(`\\bresource\\s*:\\s*${literal}`, 'u'),
    // SQL montado com parâmetro: `r.resource = ${'finance'}` ou `= ${cond ? 'finance-cost-centers' : ...}`.
    new RegExp(`\\bresource\\s*=\\s*\\$\\{[^}]*${literal}`, 'u'),
    // Variável `resource` comparada com o recurso antigo (`if (resource === 'finance')`).
    new RegExp(`(?<![.\\w])resource\\s*[!=]==?\\s*${literal}`, 'u'),
  ];
  return patterns.some((pattern) => pattern.test(line));
}

/** Declarações tipadas como recurso de registro (`WorkspaceRecordResource`) que citam um recurso antigo. */
function typedDeclarationHits(source: string): Array<{ index: number; resource: string }> {
  const hits: Array<{ index: number; resource: string }> = [];
  const declaration = /\b(?:const|let)\s+\w+\s*(?::[^=;]*)?=/gu;
  for (let match = declaration.exec(source); match; match = declaration.exec(source)) {
    const start = match.index;
    let depth = 0;
    let end = match.index + match[0].length;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === '(' || char === '[' || char === '{') depth += 1;
      else if (char === ')' || char === ']' || char === '}') depth -= 1;
      else if (char === ';' && depth <= 0) break;
    }
    const statement = source.slice(start, end);
    if (!statement.includes('WorkspaceRecordResource')) continue;
    // `Record<WorkspaceRecordResource, X>`: o recurso é a CHAVE (o valor é outra coisa, ex.: módulo da memória).
    const keyed = /Record<\s*WorkspaceRecordResource\s*,/u.test(statement);
    for (const resource of LEGACY) {
      const literal = keyed
        ? new RegExp(`(?:${quoted(resource)}|(?<![\\w-])${resource}(?![\\w-]))\\s*:`, 'u')
        : new RegExp(quoted(resource), 'u');
      const found = literal.exec(statement);
      if (found) hits.push({ index: start + found.index, resource });
    }
  }
  return hits;
}

export function sweepSource(file: string, source: string): Hit[] {
  const lines = source.split(/\r?\n/u);
  const hits: Hit[] = [];
  lines.forEach((text, index) => {
    if (/^\s*(\/\/|\*|\/\*)/u.test(text)) return;
    for (const resource of LEGACY) {
      if (lineHits(text, resource)) hits.push({ file, line: index + 1, text: text.trim(), resource });
    }
  });
  for (const hit of typedDeclarationHits(source)) {
    const line = source.slice(0, hit.index).split(/\r?\n/u).length;
    if (!hits.some((existing) => existing.line === line && existing.resource === hit.resource)) {
      hits.push({ file, line, text: lines[line - 1]?.trim() ?? '', resource: hit.resource });
    }
  }
  return hits;
}

function sweep(): Hit[] {
  return walk(SOURCE_ROOT)
    .map((path) => ({ file: relativeSource(path), path }))
    .filter(({ file }) => inScope(file))
    .flatMap(({ file, path }) => sweepSource(file, readFileSync(path, 'utf8')));
}

describe('F3-C4: nenhum leitor do financeiro antigo (workspace_records)', () => {
  it('o detector acha cada jeito de ler um recurso antigo (sanidade)', () => {
    const samples: Array<[string, string]> = [
      ["await records.list({ ...scope, resource: 'finance', page: 1 });", 'finance'],
      ["eq(workspaceRecords.resource, 'finance-categories'),", 'finance-categories'],
      ["WHERE tenant_id = $1 AND resource = 'finance'", 'finance'],
      ["AND resource IN ('finance', 'tasks')", 'finance'],
      ["AND record.resource = 'finance-cost-centers'", 'finance-cost-centers'],
      ["const stale = rows.filter((record) => record.resource === 'finance');", 'finance'],
      ["const finance = byResource.get('finance')?.records;", 'finance'],
      ["return workspaceAccessTarget('finance', record, 'view');", 'finance'],
      ["billing: [workspace('finance'), contracts],", 'finance'],
      ["finance: { recordResource: 'finance', accessResources: [] },", 'finance'],
      ['AND (record.resource = ${\'finance-categories\'} AND record.id::text = ${id})', 'finance-categories'],
      ["AND ((record.resource = ${field === 'costCenterId' ? 'finance-cost-centers' : 'finance-categories'} AND x)", 'finance-cost-centers'],
      ["if (resource === 'finance' && typeof data.direction !== 'string') return false;", 'finance'],
      ["const resources = ['finance', 'tasks'] as const satisfies readonly WorkspaceRecordResource[];", 'finance'],
      ["const map = {\n  'receivable.overdue': 'finance',\n} as const satisfies Record<string, WorkspaceRecordResource>;", 'finance'],
      ["const modules: Partial<Record<WorkspaceRecordResource, string>> = {\n  finance: 'financial',\n};", 'finance'],
    ];
    for (const [source, resource] of samples) {
      expect(sweepSource('amostra.ts', source).map((hit) => hit.resource), source).toContain(resource);
    }
  });

  it('não confunde módulo, capacidade, intenção, etiqueta nem recurso de ACESSO com registro antigo', () => {
    const allowed = [
      "await modules.assertEnabled(context, 'finance');",
      "requiredCapabilities: ['finance', 'scheduler'], permissions: ['finance:read'],",
      "if (intent === 'finance') return 'financial';",
      "const tags = ['finance'];",
      "await requireAccess(request, { resource: 'finance_receivables', action: 'view' });",
      "const grants = access.grants.filter((grant) => grant.resource === 'finance_payables');",
      "actions: [{ type: 'create_task', target: 'finance', label: 'Criar ação de cobrança' }],",
      "  | 'finance'",
      '// comentário citando resource: \'finance\'',
      "const TYPES = ['customer', 'finance', 'task'] as const;",
    ];
    for (const source of allowed) expect(sweepSource('amostra.ts', source), source).toEqual([]);
  });

  it('nenhum arquivo do backend (fora das pendências declaradas) lê ou grava o financeiro antigo', () => {
    const offenders = sweep().filter((hit) => !(hit.file in PENDING_OTHER_TASKS));
    expect(offenders.map((hit) => `${hit.file}:${hit.line} [${hit.resource}] ${hit.text}`)).toEqual([]);
  });

  it('a lista de pendências só diminui e nunca tem arquivo da C4', () => {
    const dirty = new Set(sweep().map((hit) => hit.file));
    const stale = Object.keys(PENDING_OTHER_TASKS).filter((file) => !dirty.has(file));
    expect(stale).toEqual([]);
    expect(C4_FILES.filter((file) => file in PENDING_OTHER_TASKS)).toEqual([]);
  });
});
