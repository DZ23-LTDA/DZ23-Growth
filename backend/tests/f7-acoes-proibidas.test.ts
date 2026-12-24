import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { SCREEN_ONLY_ACTIONS } from '../api/src/agent-executions/propose-action.service.js';

import type typescript from 'typescript';
import type { DatabaseService } from '../api/src/database/index.js';
import type { FastifyInstance } from 'fastify';

/*
 * F7-C5 (REQ-F7-058 e 065): nenhuma ação da Sofia paga, transfere, emite ou cancela nota, muda acesso ou apaga. O vigia lê o CÓDIGO das
 * ferramentas pelo compilador, a partir de `builtin-agent-tools.ts` e de tudo o que ele importa na pasta: o que elas importam (lista
 * fechada, com o nome original, então apelido não esconde), o que chamam e o SQL que escrevem. Porta nova exige mudar esta lista.
 */
const ts = createRequire(import.meta.url)('typescript') as typeof typescript;
const folder = new URL('../api/src/agent-executions/', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, folder), 'utf8');

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  zod: ['z'], 'node:crypto': ['randomUUID', 'createHash'], 'drizzle-orm': ['and', 'eq', 'inArray', 'isNull'],
  '../../../shared/src/money.js': ['formatBRL', 'MoneyError', 'toCents', 'applyBp'],
  '../access-control/access-policy.js': ['decideAccess'],
  '../access-control/require-access.js': ['AccessDeniedError', 'accessDeniedMessage'],
  '../audit-trail/audit-writer.js': ['auditHook', 'auditSinkOf', 'AuditWriteError', 'recordAuditMaybeInForeignTransaction'],
  '../audit-trail/workspace-record-audit.js': ['auditedRecordWrites'],
  '../automations/automation.service.js': ['AutomationService'],
  '../billing/index.js': ['requireValidLicense'],
  '../companies/business-time-zone.js': ['readCompanyTimeZone'],
  '../crm/crm.schema.js': ['crmOpportunities'],
  '../crm/crm.service.js': ['CrmService', 'drizzleCrmStore', 'postgresCrmLookups'],
  '../crm/crm.types.js': ['CrmApiError'],
  '../dunning/channels/channel.port.js': ['normalizeBrazilPhone'],
  '../dunning/dunning.repository.js': ['DrizzleDunningRepository'],
  '../dunning/whatsapp-queue.js': ['dunningOutboundPolicy'],
  // Conta a RECEBER (`createDocument`); pagar é outro serviço, que não está aqui.
  '../finance/ledger/ledger.service.js': ['FinanceLedgerService', 'PostgresFinancePartyReader', 'postgresFinanceLedgerDeps'],
  '../finance/setup/setup.repository.js': ['DrizzleFinanceSetupRepository', 'provisionFinanceDefaults'],
  '../inbox/drizzle-inbox.repository.js': ['DrizzleInboxRepository'],
  '../inbox/inbox.service.js': ['InboxService'],
  '../inbox/inbox.types.js': ['InboxError'],
  '../inbox/links/conversation-actions.service.js': ['openConversationToView', 'reviewContactLink', 'usableParty'],
  '../inbox/links/links.repository.js': ['PostgresLinksStore'],
  '../messaging-policy/index.js': ['DrizzleMessagingPolicyRepository'],
  '../omnichannel/drizzle-omnichannel.repository.js': ['DrizzleOmnichannelRepository'],
  '../omnichannel/outbound-policy.js': ['renderTemplate'],
  '../omnichannel/provider-reasons.js': ['deliveryLabel', 'outboundReason'],
  '../parties/parties.repository.js': ['DrizzlePartiesRepository'],
  // Cobrar de um cliente é permitido (com aprovação); os lotes de pagamento ficam em `payments/batches`.
  '../payments/charges/index.js': ['ChargeError', 'ChargesService', 'DrizzleChargesRepository'],
  '../plugins/payments-charges.js': ['authorizer', 'chargesServiceOptions'],
  '../routes/crm/crm.schemas.js': ['createOpportunityBodySchema'],
  '../routes/sales/sales.schemas.js': ['createSalesDocumentBodySchema'],
  '../routes/whatsapp/whatsapp-outbound.handlers.js': ['prepareQueuedWhatsApp', 'runQueueBriefly'],
  '../sales/noop-inventory.port.js': ['NoopInventoryPort'],
  '../sales/sales-access.js': ['canApproveSales', 'decideSalesRecord', 'salesFinanceScopes'],
  '../sales/sales-totals.js': ['computeTotals'],
  '../sales/sales.service.js': ['SalesService', 'postgresSalesLookups', 'postgresSalesStore', 'salesDocumentNotFound'],
  '../workspace-records/workspace-module-access.service.js': ['WorkspaceModuleAccessService'],
  '../workspace-records/workspace-records.repository.js': ['WorkspaceRecordsRepository'],
};
const APP = ['billing', 'automation', 'automationCapabilities', 'inbox'];
/** Nomes de quem paga, transfere, liquida, emite, cancela, muda acesso ou apaga. */
const FORBIDDEN = /^(?:pay|transfer|settle|refund|emit|issue|authoriz(?:e|ar)(?:Invoice|Document|Batch)|submit|cancel|void|delete|remove|purge|destroy|truncate|revoke|invite|assign(?:Role|Profile)|set(?:Role|Profile|Grant|Access)|convert|confirm(?:Sale|Order)|execute(?:Batch|Payment)|raw|unsafe)(?=[A-Z]|$)/u;
const SQL_WRITE = /\b(?:delete\s+from|truncate|insert\s+into|update\s+(?:public\.)?\w+\s+set|grant\s+\w+\s+on|drop\s+table)\b/iu;

function violations(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const flag = (what: string) => { found.push(`${file}: ${what}`); };
  const importOf = (module: string, clause: typescript.ImportClause | undefined) => {
    if (clause?.isTypeOnly || module.startsWith('./')) return;
    const allowed = Object.hasOwn(ALLOWED, module) ? ALLOWED[module]! : undefined;
    if (!allowed) { flag(`importa ${module}`); return; }
    if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) { flag(`importa ${module} inteiro`); return; }
    for (const item of clause.namedBindings.elements) {
      const name = (item.propertyName ?? item.name).text;
      if (!item.isTypeOnly && !allowed.includes(name)) flag(`importa ${name} de ${module}`);
    }
  };
  const visit = (node: typescript.Node): void => {
    if (ts.isImportDeclaration(node)) { importOf((node.moduleSpecifier as typescript.StringLiteral).text, node.importClause); return; }
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) flag(`reexporta ${node.moduleSpecifier.getText()}`);
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) flag('import() dinâmico');
      if (ts.isIdentifier(node.expression) && ['require', 'eval', 'fetch', 'Function'].includes(node.expression.text)) flag(`chama ${node.expression.text}`);
      if (ts.isElementAccessExpression(node.expression)) flag(`chama por colchete: ${node.expression.getText()}`);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (FORBIDDEN.test(node.name.text)) flag(`usa .${node.name.text}`);
      if (node.expression.getText() === 'app' && !APP.includes(node.name.text)) flag(`usa app.${node.name.text}`);
    }
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression;
      if (ts.isStringLiteralLike(key) || node.expression.getText() === 'app') flag(`acessa por colchete: ${node.getText()}`);
    }
    // const { transfer } = service;  const { [nome]: x } = service;
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isComputedPropertyName(key) || FORBIDDEN.test(key.getText())) flag(`desmonta ${key.getText()}`);
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && SQL_WRITE.test(node.getText())) flag('escreve SQL de gravação');
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** As ferramentas e tudo o que elas usam nesta pasta. */
function actionFiles(): string[] {
  const seen = new Set<string>();
  const queue = ['builtin-agent-tools.ts'];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, name] of read(file).matchAll(/^import (?!type).* from '\.\/([\w.-]+)\.js';$/gmu)) queue.push(`${name}.ts`);
  }
  return [...seen].sort();
}

describe('F7-C5: o que as ações da Sofia não fazem', () => {
  it('o código das ações só alcança as portas da lista, e a única exclusão é desfazer a própria tarefa', () => {
    const files = actionFiles();
    expect(files).toEqual(expect.arrayContaining(['agent-commercial.ts', 'agent-finance.ts', 'builtin-agent-tools.ts', 'business-actions.ts']));
    // `tasks.create` apaga a tarefa que acabou de criar quando as ferramentas são desligadas no meio.
    expect(files.flatMap((file) => violations(file, read(file)))).toEqual(['builtin-agent-tools.ts: usa .delete']);
  });

  it.each([
    ['lote de pagamento', "import { PaymentBatchesService } from '../payments/batches/index.js';"],
    ['apelido', "import { cancelCharge as criar } from '../payments/charges/index.js';"],
    ['módulo inteiro', "import * as cobranca from '../payments/charges/index.js';"],
    ['emissão fiscal', "import { IssuanceService } from '../fiscal/issuance/index.js';"],
    ['import dinâmico', "const x = await import('../payments/batches/index.js');"],
    ['transferência', 'await bank.transferBetweenAccounts(input);'],
    ['baixa', 'await finance.settle(tx, input);'],
    ['colchete', "await bank['transfer'](input);"],
    ['colchete calculado', 'await bank[name](input);'],
    ['desmontado', 'const { cancel: seguir } = charges; await seguir(id);'],
    ['guardado antes', 'const f = service.issueInvoice; await f(input);'],
    ['decorador do app', 'await app.paymentBatches.create(input);'],
    ['acesso', 'await members.setRole(user, "owner");'],
    ['apagar', 'await records.delete({ id });'],
    ['SQL', 'await tx.execute(sql`UPDATE public.fin_installments SET status = ${x}`);'],
    ['rede', "await fetch('https://exemplo.test');"],
  ])('o vigia acusa: %s', (_name, source) => {
    expect(violations('mutacao.ts', source)).not.toEqual([]);
  });

  it('o vigia não acusa o que é permitido', () => {
    expect(violations('ok.ts', "import { ChargesService } from '../payments/charges/index.js';\nawait new ChargesService(options).create(context, scope, input);")).toEqual([]);
  });

  it('nenhuma ferramenta pede acesso de aprovar, excluir, pagar, emitir nota ou mexer em usuários', () => {
    const registry = createBuiltinAgentToolRegistry({ billing: { features: {} } } as unknown as FastifyInstance, {} as DatabaseService);
    const names = registry.list().map((tool) => tool.name);
    expect(names).toHaveLength(12);
    for (const name of names) {
      const target = registry.get(name).accessTarget!;
      expect(['view', 'create', 'edit'], name).toContain(target.action);
      expect(['finance_payables', 'bank_accounts', 'fiscal', 'users'], name).not.toContain(target.resource);
      // Ligar e desligar uma automação já exigia configurar a empresa; é a única.
      expect(target.resource === 'settings', name).toBe(name === 'automations.set_enabled');
      expect(Object.keys(SCREEN_ONLY_ACTIONS)).not.toContain(name);
    }
  });
});
