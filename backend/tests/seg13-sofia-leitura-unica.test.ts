import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * SEG-13: conversa, mensagem, tarefa, cadastro e memória só chegam à Sofia por `SofiaReading`, onde está o corte por dono do número. Quem
 * precisar de uma leitura nova acrescenta um método lá, com o teste dele em seg13-sofia-dono-atual, e não uma exceção aqui.
 */
const SRC = fileURLToPath(new URL('../api/src/', import.meta.url));
const READING = 'ai/sofia/enterprise/sofia-reading.ts';

/** Onde a Sofia e os agentes leem dados da empresa. */
const WATCHED = ['ai/', 'agent-executions/', 'dashboard/dashboard-insight', 'composition/sofia/'];

const DIRECT_READS: ReadonlyArray<readonly [string, RegExp]> = [
  ['registro da empresa', /\b\w*[rR]ecords\??\.(?:list|listAll|get|getMany|find\w*|search\w*)\(/u],
  ['registro da empresa', /\blistAllWorkspaceRecordItems\(/u],
  ['registro da empresa', /\b(?:FROM|JOIN)\s+(?:public\.)?workspace_records\b/iu],
  ['cadastro ou venda', /\b(?:searchCommercialContext|findCustomerByChannelPhone)\(/u],
  ['cadastro ou venda', /\bparties\??\.(?:list|get|find\w*|search\w*)\(/u],
  ['caixa de entrada', /\b(?:FROM|JOIN)\s+(?:public\.)?inbox_\w+/iu],
  ['caixa de entrada', /\b(?:inbox|omnichannel)\w*\??\.(?:list|get|find|search|read)\w*\(/iu],
  ['registro da Sofia', /\b(?:FROM|JOIN)\s+(?:public\.)?sofia_(?:conversation_log|human_queue|response_evaluations)\b/iu],
];

/** Lê, mas não é para a Sofia responder: cada um com o porquê. */
const NOT_FOR_REPLIES: Readonly<Record<string, string>> = {
  [READING]: 'a leitura única',
  'ai/sofia/forget/idempotency/in-memory-sofia-forget-idempotency.repository.ts': 'mapa em memória dos pedidos de esquecer',
  'agent-executions/agent-commercial.ts': 'cadastro escolhido pela pessoa, pelo identificador',
  'agent-executions/agent-finance.ts': 'nome do cliente do título, pelo cadastro escolhido',
  'agent-executions/builtin-agent-tools.ts': 'cadastro escolhido pela pessoa, para a ferramenta que ela confirma',
};

/** Todo lugar que fala com o modelo. Um novo entra aqui depois de alguém conferir de onde vem o que ele manda. */
const MODEL_USERS = [
  'agent-executions/agent-execution.service.ts',
  'ai/sofia/enterprise/sofia-enterprise.factory.ts',
  'ai/sofia/enterprise/sofia-enterprise.service.ts',
  'ai/sofia/enterprise/sofia-llm.provider.ts',
  'ai/sofia/enterprise/tenant-sofia-llm.provider.ts',
  'dashboard/dashboard-insight.service.ts',
  // O site: sem empresa, só o que o visitante digita.
  'plugins/public-sofia.ts',
];

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/.*$/gmu, '$1');
const directReads = (source: string): string[] => [...new Set(DIRECT_READS.filter(([, pattern]) => pattern.test(withoutComments(source))).map(([name]) => name))];
const asksTheModel = (source: string): boolean => /\b(?:llm|\w*[lL]lmProvider|fallback|tenant|provider)\??\.generate\(/u.test(withoutComments(source));

const files = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
const read = (file: string): string => readFileSync(join(SRC, file), 'utf8');

describe('SEG-13: a leitura da Sofia é uma só', () => {
  it('nenhum arquivo da Sofia ou dos agentes lê conversa, tarefa ou cadastro por fora', () => {
    const watched = files.filter((file) => WATCHED.some((place) => file.startsWith(place)));
    expect(watched.length).toBeGreaterThan(50);
    const outside = watched.filter((file) => directReads(read(file)).length > 0).sort();
    expect(outside).toEqual(Object.keys(NOT_FOR_REPLIES).sort());
  });

  it('quem fala com o modelo está numa lista fechada', () => {
    expect(files.filter((file) => asksTheModel(read(file))).sort()).toEqual(MODEL_USERS);
  });

  it('o resumo do painel recebe os registros já preparados para a Sofia', () => {
    const plugin = withoutComments(read('plugins/public-dashboard.ts'));
    const insight = plugin.slice(plugin.indexOf("'/api/dashboard/insight'"));
    expect(insight).toMatch(/dashboardFor\(request, 'sofia'\)\.summary\(/u);
    expect(insight).not.toMatch(/dashboardFor\(request, 'person'\)/u);
    expect(plugin).toMatch(/reader === 'sofia' \? forSummary\(visible\)/u);
  });

  it('reconhece uma ferramenta nova que leia direto', () => {
    for (const tool of [
      'const found = await deps.workspaceRecords.list({ ...scope, resource: "whatsapp" });',
      'await this.records.get({ ...scope, resource: "tasks", id });',
      'const rows = await tx.execute(sql`SELECT body FROM public.inbox_messages`);',
      'const rows = await tx.execute(sql`SELECT 1 FROM sofia_human_queue`);',
      'await searchCommercialContext(readers, input);',
      'await app.inboxRepository.listConversations(scope);',
      'await deps.parties.list(scope, {});',
    ]) expect(directReads(tool), tool).toHaveLength(1);
    expect(asksTheModel('const reply = await this.llm.generate({ messages });')).toBe(true);
    expect(directReads('const found = await this.reading.list({ resource: "whatsapp" }); // records.list(')).toEqual([]);
  });
});
