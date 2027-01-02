/**
 * F4-D4: dublês SINTETICOS para a emissão v2 (sem rede, sem banco). O provedor falso segue a porta
 * `FiscalProviderClientV2` e devolve o que o roteiro do teste manda; a prova autorizada é coerente com o catálogo da
 * D1b (chave 44 com o modelo e DV certos, protocolo de 15 dígitos começando por 9, tpAmb 2) e vem SEMPRE como
 * simulador/simulação. A escolha do provedor real é da D5: aqui não há registro de provedores.
 */
import { accessKeyCheckDigit } from '../../shared/src/fiscal-keys.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, InMemoryTaxCalculationRepository } from '../../api/src/fiscal/tax-engine/calculation.repository.js';
import { ProviderError } from '../../api/src/fiscal/providers/index.js';
import { providerRequestVaultFromSecret } from '../../api/src/fiscal/issuance/provider-request-vault.js';

import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalEnvironment,
  FiscalProviderClientV2,
  ProviderCapabilities,
  ProviderContext,
  ProviderEventOutcome,
  ProviderHealth,
  ProviderOutcome,
} from '../../api/src/fiscal/providers/index.js';
import type {
  FiscalDocumentComposer,
  FiscalDocumentComposition,
  FiscalIssueQuotaPort,
  FiscalOriginReader,
  FiscalOriginSnapshot,
  FiscalProviderResolver,
} from '../../api/src/fiscal/issuance/index.js';

export const SINTETICO_EST = '11111111-1111-4111-8111-111111111111';
export const SINTETICO_CNPJ = '12345678000195';

/** Chave de 44 posições válida (DV pela regra da A6) do modelo pedido. */
export function syntheticAccessKey(model: '55' | '65' | '57' | '67' | '58' | '99' | '62' | '76', seq = 1): string {
  // cUF 35 + AAMM 2612 + CNPJ (14) + modelo + série 001 + número (9) + tpEmis 1 + código (8) = 43 posições.
  const base = `352612${SINTETICO_CNPJ}${model}001${String(seq).padStart(9, '0')}1${String(seq).padStart(8, '0')}`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

export type ScriptedOutcome = ProviderOutcome | ProviderError | Error;
export type ScriptedCancel = (ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }) | ProviderError | Error;

export function authorizedOutcome(type: DocumentKind, seq = 1, overrides: Partial<ProviderOutcome> = {}): ProviderOutcome {
  const model = type === 'nfce' ? '65' : type === 'cte' || type === 'cte_simplificado' ? '57' : type === 'cteos' ? '67' : type === 'mdfe' ? '58'
    : type === 'dce' ? '99' : type === 'nfcom' ? '62' : type === 'nfgas' ? '76' : '55';
  const accessKey = syntheticAccessKey(model, seq);
  const protocol = (type === 'dce' || type === 'nfcom' || type === 'nfgas') ? `9${String(seq).padStart(15, '0')}` : `9${String(seq).padStart(14, '0')}`;
  return {
    status: 'autorizada', providerStatus: 'autorizado', httpStatus: 200, authority: 'simulador', environment: 'simulacao',
    accessKey, protocol, number: String(seq), series: '1', authorizedAt: '2026-12-10T15:00:01.000Z',
    raw: { estado: 'autorizado', prova: { chave: accessKey, nProt: protocol, cStat: '100', tpAmb: '2', dhRecbto: '2026-12-10T15:00:01-03:00' }, marca: 'SINTETICO' },
    ...overrides,
  };
}

export function outcome(status: ProviderOutcome['status'], overrides: Partial<ProviderOutcome> = {}): ProviderOutcome {
  return { status, providerStatus: status, httpStatus: 200, authority: 'simulador', environment: 'simulacao', raw: { estado: status, marca: 'SINTETICO' }, ...overrides };
}

export function rejectedOutcome(code = '999', message = 'Rejeição SINTETICO'): ProviderOutcome {
  return outcome('rejeitada', { providerStatus: 'rejeitado', rejection: { code, message } });
}

const CAPABILITIES: ProviderCapabilities = {
  documentTypes: ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'],
  cancel: true, correctionLetter: true, voidNumbers: true, manifest: false, receivedDistribution: false, contingency: 'automatica_do_provedor', webhook: true,
  byModel: {},
};

export class FakeFiscalProvider implements FiscalProviderClientV2 {
  readonly id = 'open_notas_br' as const;
  readonly issued: Array<{ type: DocumentKind; reference: string; document: unknown; replacesReference: string | null | undefined }> = [];
  readonly consulted: Array<{ type: DocumentKind; reference: string }> = [];
  issueScript: (reference: string, type: DocumentKind) => ScriptedOutcome = (_reference, type) => authorizedOutcome(type);
  consultScript: (reference: string, type: DocumentKind) => ScriptedOutcome = () => outcome('processando');

  capabilities(): ProviderCapabilities {
    return CAPABILITIES;
  }

  async issue(_ctx: ProviderContext, req: { type: DocumentKind; reference: string; document: Readonly<Record<string, unknown>> }): Promise<ProviderOutcome> {
    this.issued.push({ type: req.type, reference: req.reference, document: req.document, replacesReference: (req as { replacesReference?: string | null }).replacesReference });
    return settle(this.issueScript(req.reference, req.type));
  }

  async consult(_ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<ProviderOutcome> {
    this.consulted.push({ type: req.type, reference: req.reference });
    return settle(this.consultScript(req.reference, req.type));
  }

  /** F4-E1: pedidos de cancelamento recebidos e o roteiro da resposta (padrão: fora do escopo da D4). */
  readonly cancelled: Array<{ type: DocumentKind; reference: string; justification: string; environment: FiscalEnvironment; eventKey?: string }> = [];
  cancelScript: (reference: string, type: DocumentKind) => ScriptedCancel = () => new Error('fora do escopo da D4');

  async cancel(ctx: ProviderContext, req: { type: DocumentKind; reference: string; justification: string; eventKey?: string }): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }> {
    // FIX-O21 (V1): a chave do evento que o DZ23 manda ao emissor (a reconsulta só aceita a recusa com ela).
    this.cancelled.push({ type: req.type, reference: req.reference, justification: req.justification, environment: ctx.environment,
      ...(req.eventKey === undefined ? {} : { eventKey: req.eventKey }) });
    const value = this.cancelScript(req.reference, req.type);
    if (value instanceof Error) throw value;
    return value;
  }

  correctionLetter(): never { throw new Error('fora do escopo da D4'); }
  voidNumbers(): never { throw new Error('fora do escopo da D4'); }
  downloadXml(): never { throw new Error('fora do escopo da D4'); }
  downloadPdf(): never { throw new Error('fora do escopo da D4'); }
  listReceived(): never { throw new Error('fora do escopo da D4'); }
  manifest(): never { throw new Error('fora do escopo da D4'); }
  verifyWebhook(): never { throw new Error('fora do escopo da D4'); }
  async healthCheck(): Promise<ProviderHealth> {
    return { status: 'ok', checkedAt: '2026-12-10T15:00:00.000Z', latencyMs: null, message: 'Provedor SINTETICO de teste.' };
  }
}

function settle(value: ScriptedOutcome): ProviderOutcome {
  if (value instanceof Error) throw value;
  return value;
}

/** Identidade da conexão SINTETICA (F4-FIX-DS-D, item 7); troque `connectionRef` no resolvedor para simular outra conta. */
export const SINTETICO_CONNECTION_REF = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1:0123456789abcdef0123456789abcdef';

export function fakeResolver(provider: FakeFiscalProvider, environment: FiscalEnvironment = 'simulacao', options: { notConnected?: boolean } = {}): FiscalProviderResolver & { issueCalls: number; connectionRef: string } {
  const resolver = {
    issueCalls: 0,
    connectionRef: SINTETICO_CONNECTION_REF,
    async forIssue(scope: { tenantId: string; companyId: string }, input: { establishmentId: string }) {
      resolver.issueCalls += 1;
      if (options.notConnected) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
      return { client: provider, providerId: provider.id, environment, context: contextFor(scope, input.establishmentId, environment, resolver.connectionRef) };
    },
    async forDocument(scope: { tenantId: string; companyId: string }, doc: { environment: FiscalEnvironment; establishmentId: string }) {
      if (options.notConnected) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
      return { client: provider, providerId: provider.id, environment: doc.environment, context: contextFor(scope, doc.establishmentId, doc.environment, resolver.connectionRef) };
    },
  };
  return resolver;
}

function contextFor(scope: { tenantId: string; companyId: string }, establishmentId: string, environment: FiscalEnvironment, connectionRef: string): ProviderContext {
  return {
    ...scope, establishmentId, emitterCnpj: SINTETICO_CNPJ, environment,
    credential: { apiKey: 'chave-SINTETICO-nao-real', baseUrl: 'http://127.0.0.1:4680', connectionRef },
  };
}

/**
 * F4-L1: a origem que o caminho v2 usa para cada modelo (o gatilho trg_fiscal_documents_l1_cut, migração 20261210001430,
 * recusa nota com origem de outro modelo): os testes de integração com origens SINTETICAS emitem com esta.
 */
export function syntheticOriginKind(type: DocumentKind): FiscalOriginSnapshot['kind'] {
  if (type === 'cte' || type === 'cteos' || type === 'cte_simplificado') return 'prestacao_transporte';
  if (type === 'mdfe') return 'manifesto';
  if (type === 'dce') return 'declaracao_conteudo';
  if (type === 'nfcom' || type === 'nfgas') return 'contrato_ciclo';
  return 'manual';
}

/** Relógio da emissão no dia da operação de `fakeOrigins`: a trava da Reforma compara as duas datas, e o teste não pode depender do dia em que roda. */
export const emissionClock = { now: () => new Date('2026-12-10T15:00:00.000Z') };

/** Origens SINTETICAS: id → dono e data do fato. */
export function fakeOrigins(owners: Record<string, string> = {}): FiscalOriginReader & { reads: number } {
  const reader = {
    reads: 0,
    async read(_tx: unknown, _scope: unknown, origin: { kind: FiscalOriginSnapshot['kind']; id: string }, actor: { actorId: string }): Promise<FiscalOriginSnapshot> {
      reader.reads += 1;
      return {
        kind: origin.kind, id: origin.id, ownerUserId: owners[origin.id] ?? actor.actorId, factDate: '2026-12-10', recipientPartyId: null,
        referencedDocumentId: null, payload: { itens: [{ descricao: 'Serviço SINTETICO', valorCents: 10_000 }] },
      };
    },
  };
  return reader;
}

/** Compositor SINTETICO: um item com ICMS de 18 % (configuração de teste, nunca lei); o hash muda com `version`. */
export function fakeComposer(state: { version: number } = { version: 1 }): FiscalDocumentComposer & { state: { version: number }; previewHash(): string } {
  const hash = () => `${String(state.version).padStart(2, '0')}`.repeat(32).slice(0, 64);
  return {
    state,
    previewHash: hash,
    async compose(_tx, input): Promise<FiscalDocumentComposition> {
      return {
        previewHash: hash(),
        cityIbge: '3550308',
        totals: { documentCents: 10_000, withheldCents: 0, expectedNetCents: 10_000 },
        document: { itens: [{ valor_cents: 10_000, icms_cents: 1_800, icms_ppm: 180_000 }], marca: 'SINTETICO' },
        calculation: {
          tenantId: input.scope.tenantId, companyId: input.scope.companyId, establishmentId: input.establishmentId,
          input: { origem: input.origin.id, versao: state.version, marca: 'SINTETICO' }, factDate: input.origin.factDate, knownAt: input.knownAt,
          engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE, rules: [{ id: 'regra-sintetico', version: 1 }],
          result: {
            items: [{ itemId: '1', taxes: [{ taxKind: 'icms', cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-sintetico', ruleVersion: 1, informative: false, withheld: false }] }],
            totals: { icms: { amountCents: 1_800 } },
          },
          totalCents: 1_800, createdBy: input.actorId,
        },
      };
    },
  };
}

export function fakeQuota(): FiscalIssueQuotaPort & { consumed: number; refunded: number } {
  const quota = {
    consumed: 0,
    refunded: 0,
    async assertAvailable() { /* sempre há cota no teste */ },
    async consume() { quota.consumed += 1; },
    async refund() { quota.refunded += 1; },
  };
  return quota;
}

export function calculations() {
  return new InMemoryTaxCalculationRepository();
}

/** F4-E5: cofre do corpo guardado com um segredo SINTETICO (o de produção vem do JWT_SECRET, como as credenciais). */
export const SINTETICO_VAULT_SECRET = 'segredo-SINTETICO-do-cofre-fiscal-0123456789abcdef';
export function syntheticRequestVault() {
  return providerRequestVaultFromSecret(SINTETICO_VAULT_SECRET);
}
