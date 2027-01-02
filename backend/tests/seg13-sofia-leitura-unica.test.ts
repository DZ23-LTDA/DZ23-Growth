import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type typescript from 'typescript';

// Mesmo carregamento de `f5-sem-segunda-conexao.test.ts` (sem passar o compilador pelo transformador do vite).
const ts = createRequire(import.meta.url)('typescript') as typeof typescript;

/*
 * SEG-13: conversa, mensagem, tarefa, cadastro e memória só chegam à Sofia por `SofiaReading`, onde está o corte por dono do número. Quem
 * precisar de uma leitura nova acrescenta um método lá, com o teste dele em seg13-sofia-dono-atual, e não uma exceção aqui.
 *
 * A regra é de dependência, lida na árvore do código (comentário não conta):
 * - módulo de fora só entra se está em NEUTRAL, os que não entregam conversa, mensagem, contato nem cadastro. Ajudante novo também para aqui;
 * - o que se recebe pronto (`app.workspaceRecords` e afins) não pode nem ser citado, seja qual for a forma de usar depois;
 * - tabela desses dados não pode aparecer em texto nenhum.
 */
const SRC = fileURLToPath(new URL('../api/src/', import.meta.url));

/** Onde a Sofia e os agentes leem dados da empresa. */
const WATCHED = ['ai/', 'agent-executions/', 'dashboard/dashboard-insight', 'composition/sofia/'];
const isWatched = (path: string): boolean => WATCHED.some((place) => path.startsWith(place));

/** Módulos de fora que não entregam conversa, mensagem, contato nem cadastro. Um novo entra depois de alguém conferir isso. */
const NEUTRAL = new Set([
  '../../shared/src/money',
  'access-control/access-policy', 'access-control/access.types', 'access-control/record-access', 'access-control/require-access', 'assets/index',
  'audit-trail/audit-trail.service', 'audit-trail/audit-writer', 'audit-trail/index', 'audit-trail/workspace-record-audit',
  'billing/index', 'billing/licenses/license.service', 'billing/usage/plan-limit.service', 'composition/audit/index', 'composition/tenant/index',
  'config/config.service', 'config/env', 'core/sensitive-text', 'dashboard/dashboard-commercial.source', 'dashboard/dashboard.types', 'database/index',
  'integration-connections/index', 'integration-connections/integration-connection.errors', 'integration-connections/integration-connection.types',
  'integration-connections/integration-credential.crypto', 'integration-connections/ollama-integration.consumer', 'parties/party-reach',
  'security/index', 'security/public-network-fetch', 'storage/index', 'tenant/index', 'whatsapp/index',
]);
/** Só o formato do dado, que não lê nada. */
const DATA_SHAPES = new Set(['WorkspaceRecordData', 'WorkspaceRecordResource', 'CommercialContextItem', 'CommercialContextKind', 'CommercialContextReaders']);

/** O que a API já entrega pronto a quem recebe `app` ou as dependências. */
const READY = new Set(['workspaceRecords', 'records', 'omnichannel', 'omnichannelOutbox', 'omnichannelDispatch', 'inbox', 'parties', 'recordHistoryAccess', 'posSales', 'posQuotes']);
const TABLE = /\b(?:workspace_records|workspace_activity_events|inbox_(?:messages|conversations|contacts|audit_events|number_changes|channel_\w+)|parties|party_\w+|sofia_(?:conversation_log|human_queue|response_evaluations|media_files))\b/giu;

/** Alcança estes dados, mas não para a Sofia responder: cada um com o porquê e exatamente o que alcança, e quantas vezes o cita. */
const ELSEWHERE: Readonly<Record<string, { why: string; reaches: Readonly<Record<string, number>> }>> = {
  'agent-executions/agent-commercial.ts': {
    why: 'cadastro escolhido pela pessoa, pelo identificador, e a oportunidade que ela confirma',
    reaches: {
      'crm/crm.schema: crmOpportunities': 1,
      'crm/crm.service: CrmContext': 1,
      'crm/crm.service: CrmLookups': 1,
      'crm/crm.service: CrmQuoteGateway': 1,
      'crm/crm.service: CrmService': 1,
      'crm/crm.service: CrmStore': 1,
      'crm/crm.service: drizzleCrmStore': 1,
      'crm/crm.service: postgresCrmLookups': 1,
      'crm/crm.types: CrmOpportunity': 1,
      'crm/crm.types: CrmScope': 1,
      'parties/parties.repository: DrizzlePartiesRepository': 1,
      'parties/parties.types: Party': 1,
      'pronto: parties': 2,
    },
  },
  'agent-executions/agent-finance.ts': {
    why: 'nome do cliente do título, pelo cadastro escolhido',
    reaches: {
      'finance/ledger/ledger.service: FinanceActor': 1,
      'finance/ledger/ledger.service: FinanceLedgerAuditWriter': 1,
      'finance/ledger/ledger.service: FinanceLedgerService': 1,
      'finance/ledger/ledger.service: FinancePartyReader': 1,
      'finance/ledger/ledger.service: PostgresFinancePartyReader': 1,
      'finance/ledger/ledger.service: postgresFinanceLedgerDeps': 1,
      'finance/setup/setup.repository: DrizzleFinanceSetupRepository': 1,
      'finance/setup/setup.repository: FinanceScope': 1,
      'finance/setup/setup.repository: FinanceSetupRepository': 1,
      'finance/setup/setup.repository: provisionFinanceDefaults': 1,
      'pronto: parties': 3,
    },
  },
  'agent-executions/builtin-agent-tools.ts': {
    why: 'cadastro escolhido pela pessoa e gravação da ferramenta que ela confirma',
    reaches: {
      'pronto: parties': 4,
      'pronto: records': 5,
      'routes/whatsapp/whatsapp-outbound.handlers: sendWhatsAppForScope': 1,
      'workspace-records/workspace-module-access.service: WorkspaceModuleAccessService': 1,
      'workspace-records/workspace-records.repository: WorkspaceRecordsRepository': 1,
    },
  },
  'agent-executions/drizzle-agent-execution.repository.ts': {
    why: 'só a configuração do agente (recurso agents)',
    reaches: {
      'pronto: workspaceRecords': 7,
      'workspace-records/index: workspaceRecords': 1,
    },
  },
  'ai/sofia/enterprise/multimodal/media-registry.ts': {
    why: 'dono do arquivo recebido; não lê mensagem',
    reaches: {
      'tabela: sofia_media_files': 2,
    },
  },
  'ai/sofia/enterprise/sofia-enterprise.actions.ts': {
    why: 'títulos do financeiro, sem telefone; os registros só passam para a leitura única e para gravar',
    reaches: {
      'finance/finance-read-backend: FinanceReadBackend': 1,
      'finance/finance-read-backend: listVisibleTitles': 1,
      'finance/ledger/ledger.types: TitleRow': 1,
      'pronto: records': 7,
    },
  },
  'ai/sofia/enterprise/sofia-enterprise.factory.ts': {
    why: 'monta a leitura única',
    reaches: {
      'commercial-context/commercial-context: postgresCommercialContextReaders': 1,
      'finance/finance-read-backend: financeReadBackendOf': 1,
      'omnichannel/previous-owner: isPreviousOwnerMessage': 1,
      'pronto: workspaceRecords': 2,
    },
  },
  'ai/sofia/enterprise/sofia-reading.ts': {
    why: 'a leitura única',
    reaches: {
      'commercial-context/channel-customer: findCustomerByChannelPhone': 1,
      'commercial-context/commercial-context: CommercialContextInput': 1,
      'commercial-context/commercial-context: searchCommercialContext': 1,
      'omnichannel/previous-owner: isPreviousOwnerRecord': 1,
      'parties/parties.types: Party': 1,
      'pronto: records': 6,
      'workspace-records/index: WorkspaceRecordListInput': 1,
      'workspace-records/index: WorkspaceRecordListResult': 1,
      'workspace-records/index: WorkspaceRecordsRepository': 1,
    },
  },
  'ai/sofia/forget/idempotency/in-memory-sofia-forget-idempotency.repository.ts': {
    why: 'mapa em memória dos pedidos de esquecer',
    reaches: {
      'pronto: records': 6,
    },
  },
  'ai/sofia/orchestrator/sofia-orchestrator.schema.ts': {
    why: 'nome das tabelas em que a Sofia anota',
    reaches: {
      'tabela: sofia_conversation_log': 1,
      'tabela: sofia_human_queue': 1,
    },
  },
  'composition/sofia/sofia-forget.executor.ts': {
    why: 'o apagamento pedido; nada volta para uma resposta',
    reaches: {
      'privacy/subject-requests/erase-jobs: ConversationErasePorts': 1,
      'privacy/subject-requests/erase-jobs: PrivacyEraseJobs': 1,
      'privacy/subject-requests/legal-hold-guard: LegalHoldError': 1,
      'privacy/subject-requests/legal-hold-guard: companyHasLegalHold': 1,
      'privacy/subject-requests/legal-hold-guard: underLegalHold': 1,
      'privacy/subject-requests/legal-hold-reach: holdReached': 1,
      'privacy/subject-requests/legal-hold-reach: keepLegalHolds': 1,
      'privacy/subject-requests/legal-hold-reach: lockLegalHolds': 1,
      'privacy/subject-requests/legal-hold-reach: reachItems': 1,
      'privacy/subject-requests/party-conversations.eraser: eraseConversations': 1,
      'privacy/subject-requests/party-conversations.finder: conversationById': 1,
      'privacy/subject-requests/party-conversations.finder: conversationsOfParty': 1,
      'pronto: records': 1,
    },
  },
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

const MADE_UP = './endereço montado na hora';
function moduleOf(node: typescript.Node): { path: string; names: string[] } | undefined {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    const named = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
    const whole = !named || !(ts.isNamedImports(named) || ts.isNamedExports(named)) || (ts.isImportDeclaration(node) && node.importClause?.name !== undefined);
    return { path: node.moduleSpecifier.text, names: whole ? ['*'] : named.elements.map((item) => (item.propertyName ?? item.name).text) };
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) return { path: node.argument.literal.text, names: [node.qualifier?.getText() ?? '*'] };
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
    const [first] = node.arguments;
    return { path: first && ts.isStringLiteralLike(first) ? first.text : MADE_UP, names: ['*'] };
  }
  return undefined;
}

/** O que este arquivo alcança de conversa, mensagem, contato ou cadastro, e quantas vezes o cita. */
function reaches(file: string, source: string): Record<string, number> {
  const found: string[] = [];
  const visit = (node: typescript.Node): void => {
    const module = moduleOf(node);
    if (module?.path.startsWith('.')) {
      const path = posix.join(posix.dirname(file), module.path).replace(/\.(?:js|ts)$/u, '');
      if (module.path === MADE_UP || (!isWatched(path) && !NEUTRAL.has(path))) found.push(...module.names.filter((name) => !DATA_SHAPES.has(name)).map((name) => `${path}: ${name}`));
    } else if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      const inBrackets = ts.isStringLiteralLike(node) && (ts.isElementAccessExpression(node.parent) || ts.isPropertyName(node) && ts.isBindingElement(node.parent));
      if (READY.has(node.text) && (ts.isIdentifier(node) || inBrackets || node.text === 'workspaceRecords')) found.push(`pronto: ${node.text}`);
      if (!ts.isIdentifier(node)) found.push(...(node.text.match(TABLE) ?? []).map((table) => `tabela: ${table.toLowerCase()}`));
    }
    ts.forEachChild(node, (child) => { if (child !== (node as { moduleSpecifier?: typescript.Node }).moduleSpecifier) visit(child); });
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return found.reduce<Record<string, number>>((count, name) => ({ ...count, [name]: (count[name] ?? 0) + 1 }), {});
}

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/.*$/gmu, '$1');
const asksTheModel = (source: string): boolean => /\b(?:llm|\w*[lL]lmProvider|fallback|tenant|provider)\??\.generate\(/u.test(withoutComments(source));

const files = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
const read = (file: string): string => readFileSync(join(SRC, file), 'utf8');

describe('SEG-13: a leitura da Sofia é uma só', () => {
  it('nenhum arquivo da Sofia ou dos agentes alcança conversa, mensagem, contato ou cadastro por fora', async () => {
    const watched = files.filter(isWatched);
    expect(watched.length).toBeGreaterThan(50);
    const outside = Object.fromEntries(watched.map((file) => [file, reaches(file, read(file))] as const).filter(([, found]) => Object.keys(found).length > 0));
    expect(outside).toEqual(Object.fromEntries(Object.entries(ELSEWHERE).map(([file, entry]) => [file, entry.reaches])));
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

  it.each([
    ['chamada direta', 'export const f = (d: any) => d.workspaceRecords.list({});'],
    ['outro nome', 'export const f = (d: any) => { const base = d.workspaceRecords; return base.list({}); };'],
    ['desestruturada', 'export const f = (d: any) => { const { list } = d.workspaceRecords; return list({}); };'],
    ['por colchete', "export const f = (d: any) => d.workspaceRecords['list']({});"],
    ['nome por colchete', "export const f = (d: any) => d['workspaceRecords'].list({});"],
    ['tabela do drizzle', 'export const f = (tx: any, workspaceRecords: any) => tx.select().from(workspaceRecords);'],
    ['quebra de linha', 'export const f = (d: any) => d.workspaceRecords\n  .list({});'],
    ['repositório novo', "import { WorkspaceRecordsRepository } from '../../../workspace-records/index.js';\nexport const f = (db: any) => new WorkspaceRecordsRepository(db).list({} as never);"],
    ['SQL', 'export const f = (tx: any, sql: any) => tx.execute(sql`SELECT data FROM public.workspace_records`);'],
    ['SQL com valor no meio', 'export const f = (tx: any, sql: any, id: string) => tx.execute(sql`SELECT ${id} FROM public.inbox_messages WHERE id = ${id}`);'],
    ['ajudante de outra pasta', "import { buscar } from '../../../search/ajudante.js';\nexport const f = buscar;"],
    ['ajudante repassado', "export { buscar } from '../../../search/ajudante.js';"],
    ['módulo carregado na hora', "export const f = async () => (await import('../../../parties/index.js')).list();"],
    ['endereço montado na hora', 'export const f = async (nome: string) => import(`../../../${nome}/index.js`);'],
    ['tipo que traz a leitura', "import type { WorkspaceRecordsRepository } from '../../../workspace-records/index.js';\nexport const f = (d: WorkspaceRecordsRepository) => d.list({} as never);"],
    ['cadastro recebido pronto', 'export const f = ({ parties }: any) => parties.list({}, {});'],
    ['caixa de entrada recebida pronta', 'export const f = (app: any) => app.inbox.listConversations({});'],
  ])('ferramenta nova que alcance estes dados por fora reprova: %s', (_form, source) => {
    expect(Object.keys(reaches('ai/sofia/enterprise/ferramenta-nova.ts', source))).not.toEqual([]);
  });

  it('ferramenta que usa a leitura única, ou só o formato do dado, passa', () => {
    expect(reaches('ai/sofia/enterprise/ferramenta-nova.ts', `import { SofiaReading } from './sofia-reading.js';
      import type { WorkspaceRecordData } from '../../../workspace-records/index.js';
      // d.workspaceRecords.list()
      export const f = async (reading: SofiaReading): Promise<WorkspaceRecordData[]> => (await reading.list({ resource: 'whatsapp' } as never)).items;`)).toEqual({});
    expect(asksTheModel('const reply = await this.llm.generate({ messages });')).toBe(true);
  });
});
