import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F2-I2: nenhum leitor (nem escritor) do backend usa os recursos antigos de `workspace_records`
 * que viraram domínio próprio na F2:
 *   contacts → parties · products → catálogo · deals → funil (crm) · contracts → contratos
 *   recorrentes · pos-quotes → documentos de venda · pos-commission-rules / pos-commissions → comissões.
 *
 * A varredura lê `backend/api/src` (menos o próprio domínio de registros, as rotas genéricas dele, as
 * migrações e o mapa de recursos do acesso) procurando os jeitos de alcançar um registro desses
 * recursos: objeto `{ ...escopo, resource: 'x' }`, `eq(workspaceRecords.resource, 'x')`, SQL
 * `resource = 'x'` / `resource IN (...)`, `.resource === 'x'`, `byResource.get('x')`,
 * `workspaceAccessTarget('x', ...)` e listas/mapas tipados como `WorkspaceRecordResource`.
 *
 * `products` e `contracts` também são nomes de RECURSO DE ACESSO (perfil); esses usos (`requireAccess`,
 * `decideAccess`, `accessTarget`) são legítimos e não contam. Por isso, nesses dois, o objeto
 * `resource: 'x'` só conta quando vem junto de escopo de registro (tenantId/companyId/...scope).
 *
 * PENDÊNCIAS DE OUTRAS TAREFAS: arquivos que ainda leem o recurso antigo e pertencem a outra tarefa
 * da onda (ou à I3). Cada entrada diz o dono. A lista só pode DIMINUIR: entrada cujo arquivo já está
 * limpo faz o teste falhar (tire a entrada), e arquivo sujo fora da lista também.
 */

const LEGACY = ['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'] as const;
const ALSO_ACCESS_RESOURCES = new Set<string>(['products', 'contracts']);

const SOURCE_ROOT = fileURLToPath(new URL('../api/src/', import.meta.url));

/** Fora da varredura por definição (o plano F2-I2): o domínio genérico de registros e o mapa do acesso. */
const EXCLUDED_PREFIXES = ['workspace-records/', 'routes/workspace-records/', 'database/migration/'] as const;
const EXCLUDED_FILES = new Set([
  'access-control/workspace-resource-map.ts',
  // Rótulos da trilha para a escrita GENÉRICA de registros (o tipo exige uma chave por recurso); não lê
  // nem grava nada. Sai com a I3, junto das rotas genéricas desses recursos.
  'audit-trail/workspace-record-audit.ts',
  // F2-I2: a lista dos recursos movidos (destino do 410 da I3) — cita os nomes de propósito.
  'workspace-records/moved-resources.ts',
]);

/**
 * Arquivo → dono da pendência. Quando a tarefa dona entregar, a entrada sai (o teste avisa).
 * Nenhum arquivo da I2 pode estar aqui.
 */
export const PENDING_OTHER_TASKS: Readonly<Record<string, string>> = Object.freeze({
  // F2 (onda 8): rota do PDV avançado vira fachada de vendas/comissões.
  'routes/pos/pos-advanced.handlers.ts': 'F2-F2 (PDV: orçamentos e comissões pela fachada do domínio novo)',
  // Estoque é F5; o saldo ainda é lido do produto antigo.
  'inventory/inventory-stock.service.ts': 'F2-I3/F5 (saldo de estoque lido do produto antigo; catálogo não guarda saldo)',
});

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

// Os nomes só têm letras e hífen (sem metacaractere de regex fora de classe).
const quoted = (resource: string) => `['"\`]${resource}['"\`]`;

function lineHits(line: string, resource: string): boolean {
  const literal = quoted(resource);
  const patterns = [
    new RegExp(`workspaceRecords\\.resource\\s*,\\s*${literal}`, 'u'),
    new RegExp(`\\bresource\\s*(=|<>|!=)\\s*'${resource}'`, 'u'),
    new RegExp(`\\bresource\\s+(NOT\\s+)?IN\\s*\\([^)]*'${resource}'`, 'iu'),
    // `grant.resource === 'products'` é concessão de perfil (recurso de acesso), não registro.
    new RegExp(`(?<!\\bgrants?)\\.resource\\s*[!=]==?\\s*${literal}`, 'u'),
    new RegExp(`\\b(byResource|resources)\\.get\\(\\s*${literal}`, 'u'),
    new RegExp(`workspaceAccessTarget\\(\\s*${literal}`, 'u'),
  ];
  if (patterns.some((pattern) => pattern.test(line))) return true;
  const objectResource = new RegExp(`\\bresource\\s*:\\s*${literal}`, 'u');
  if (!objectResource.test(line)) return false;
  if (!ALSO_ACCESS_RESOURCES.has(resource)) return true;
  // products/contracts: só conta com escopo de registro (tenant/empresa) no mesmo objeto/linha.
  return /\b(tenantId|companyId)\b|\.\.\.\w*[sS]cope\b/u.test(line);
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

describe('F2-I2: nenhum leitor do recurso antigo', () => {
  it('o detector acha cada jeito de ler um recurso antigo (sanidade)', () => {
    const samples: Array<[string, string]> = [
      ["await records.list({ ...scope, resource: 'contacts', page: 1 });", 'contacts'],
      ["eq(workspaceRecords.resource, 'products'),", 'products'],
      ["WHERE tenant_id = $1 AND resource = 'products'", 'products'],
      ["AND resource IN ('contacts', 'calendar')", 'contacts'],
      ["const stale = rows.filter((record) => record.resource === 'deals');", 'deals'],
      ["const contacts = byResource.get('contacts')?.records;", 'contacts'],
      ["return workspaceAccessTarget('deals', deal, 'edit');", 'deals'],
      ["await writes.create({ tenantId, companyId, resource: 'contracts', data });", 'contracts'],
      ["const resources = ['pos-quotes', 'pos-commissions'] as const satisfies readonly WorkspaceRecordResource[];", 'pos-quotes'],
      ["const map: Record<string, WorkspaceRecordResource> = {\n  a: 'tasks',\n  b: 'deals',\n};", 'deals'],
    ];
    for (const [source, resource] of samples) {
      expect(sweepSource('amostra.ts', source).map((hit) => hit.resource), source).toContain(resource);
    }
  });

  it('não confunde recurso de ACESSO (perfil) com registro antigo', () => {
    const allowed = [
      "await requireAccess(request, { resource: 'products', action: 'view' });",
      "accessTarget: { resource: 'contracts', action: 'create' },",
      "decideAccess(actorId, access, { resource: 'contracts', action, record: { ownerId } });",
      '// comentário citando resource: \'contacts\'',
      "const grants = access.grants.filter((grant) => grant.resource === 'products' && grant.actions.includes('edit'));",
      "const modules: Partial<Record<WorkspaceRecordResource, AiMemoryModule>> = {\n  inventory: 'products',\n};",
    ];
    for (const source of allowed) expect(sweepSource('amostra.ts', source), source).toEqual([]);
  });

  it('nenhum arquivo do backend (fora das pendências declaradas) lê ou grava os recursos antigos', () => {
    const offenders = sweep().filter((hit) => !(hit.file in PENDING_OTHER_TASKS));
    expect(offenders.map((hit) => `${hit.file}:${hit.line} [${hit.resource}] ${hit.text}`)).toEqual([]);
  });

  it('a lista de pendências só diminui: entrada de arquivo já limpo precisa sair', () => {
    const dirty = new Set(sweep().map((hit) => hit.file));
    const stale = Object.keys(PENDING_OTHER_TASKS).filter((file) => !dirty.has(file));
    expect(stale).toEqual([]);
  });
});
