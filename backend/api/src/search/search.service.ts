import { performance } from 'node:perf_hooks';

import { formatQuantityBR } from '../../../shared/src/quantity.js';
import { decideAccess } from '../access-control/access-policy.js';
import { accessResourceFor } from '../access-control/workspace-resource-map.js';
import { titleVisibilities, titleVisibilityFor } from '../finance/ledger/title-visibility.js';
import { HIDE_ALL_BLIND_SCOPE, NO_BLIND_SCOPE, blindScopeOf } from '../plugins/inventory-blind-count.js';
import { maskPartyCpf, partyDocumentSearchPolicy, shouldMaskPartyDocument } from '../routes/parties/party-access.js';
import { SEARCH_CURRENT_PHASE, SEARCH_STOCK_AVAILABLE_FROM, availableSearchTypes, escapeLikePattern, parseSearchQuery, searchPhaseReached } from './search-text.js';

import type { FastifyRequest } from 'fastify';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { MissionPhase } from '../../../shared/src/onboarding-missions.js';
import type { PartyRole } from '../parties/parties.types.js';
import type { BlindScope } from '../plugins/inventory-blind-count.js';
import type { WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';
import type { SearchBlindCountsPort, SearchCandidate, SearchRepository, SearchTypeFilter } from './search.repository.js';
import type { SearchType } from './search-text.js';

/**
 * Busca por registros com permissão (F1-G1).
 *
 * Ordem:
 * 1. valida o termo (2 a 80 caracteres);
 * 2. pede o acesso efetivo do ator NA empresa da sessão à porta `SearchAccessPort`. `null` (ou a
 *    porta padrão, `failClosedSearchAccess`, enquanto a C3 não liga a real) = nenhum resultado;
 * 3. tipo sem `view` em nenhum recurso dele não é consultado (nem contagem nem tempo de resposta
 *    entregam a existência de registros que a pessoa não pode ver — risco 2 do plano);
 * 4. o banco estreita (empresa + RLS, termo, dono para ownOnly, contas/centros de custo, unidades);
 * 5. cada candidato passa por decideAccess (view + escopo + ownOnly); só então entra, até 5 por tipo.
 */
export type SearchAccessQuery = {
  tenantId: string;
  companyId: string;
  userId: string;
  /** Requisição de origem (a porta da C3 lê os papéis e o cache por requisição dela). */
  request?: FastifyRequest;
};

export interface SearchAccessPort {
  /** Acesso efetivo do usuário na empresa. `null` quando não se sabe: a busca falha FECHADA. */
  effectiveFor(query: SearchAccessQuery): Promise<EffectiveAccess | null>;
}

/** Porta padrão até a C3 ligar o AccessService: ninguém recebe resultado. Nunca libera. */
export const failClosedSearchAccess: SearchAccessPort = Object.freeze({
  async effectiveFor(): Promise<EffectiveAccess | null> {
    return null;
  },
});

/** O que a porta por requisição precisa da C3: `AccessService.forRequest`. */
export interface RequestAccessResolver {
  forRequest(request: FastifyRequest): Promise<EffectiveAccess>;
}

/**
 * Liga a busca ao acesso da C3 (`AccessService.forRequest`): acesso do autor da requisição na
 * empresa da sessão. Sem requisição, sem sessão, ou se a requisição não é do mesmo usuário e da
 * mesma empresa da busca, devolve null (falha fechada). Erro do resolvedor propaga (500), nunca libera.
 */
export function requestScopedSearchAccess(resolver: RequestAccessResolver): SearchAccessPort {
  return {
    async effectiveFor(query) {
      const request = query.request;
      if (!request || request.authenticated !== true) return null;
      if (request.actor?.id !== query.userId) return null;
      if (request.membershipContext?.tenantId !== query.tenantId || request.membershipContext?.companyId !== query.companyId) return null;
      return resolver.forRequest(request);
    },
  };
}

export const SEARCH_RESULTS_PER_TYPE = 5;

export type SearchResult = {
  type: SearchType;
  id: string;
  title: string;
  subtitle: string | null;
  href: string;
  /** Só presente (e `true`) em registro de demonstração (F1-F3 grava `data.__demo`). */
  isDemo?: true;
  /** FIX-O15A (R4-M-01): só presente (e `true`) no produto cujo saldo some por contagem cega ativa (a tela mostra "Oculto (contagem cega)"). */
  blindCount?: true;
};

export type SearchResponse = { results: SearchResult[]; tookMs: number };

export type SearchInput = {
  tenantId: string;
  companyId: string;
  actorId: string;
  /** Termo cru, como veio da requisição; validado aqui. */
  query: unknown;
  /** Tipos pedidos; ausente = todos. */
  types?: readonly SearchType[];
  /** Unidades de negócio do usuário (tarefas e compras), como na listagem de registros. */
  businessUnitIds: readonly string[];
  /** Requisição de origem, repassada à porta de acesso. */
  request?: FastifyRequest;
};

type TypeSource = {
  /** Recurso de workspace_records; null nas tabelas próprias (notas, conversas e o domínio novo da F2). */
  recordResource: WorkspaceRecordResource | null;
  /** Recursos de acesso que o tipo pode exigir (lançamento: a receber OU a pagar). */
  accessResources: readonly AccessResource[];
  /** Tela de destino e o parâmetro que abre o registro nela. */
  href: string;
  param: 'registro' | 'documento' | 'contrato';
  untitled: string;
};

/**
 * F2-I1: cliente, fornecedor, produto, venda, contrato e oportunidade vêm do domínio novo (tabelas
 * próprias, dono em `owner_id`); cada tipo decide pelo recurso de acesso dele, com o dono como registro.
 * As telas novas abrem o registro por `?registro=` (pessoas, catálogo, funil), `?documento=` (vendas) e
 * `?contrato=` (contratos, dentro de Vendas).
 */
const TYPE_SOURCES: Readonly<Record<SearchType, TypeSource>> = Object.freeze({
  customer: { recordResource: null, accessResources: ['customers'], href: '/dashboard/contatos', param: 'registro', untitled: 'Cliente sem nome' },
  supplier: { recordResource: null, accessResources: ['suppliers'], href: '/dashboard/fornecedores', param: 'registro', untitled: 'Fornecedor sem nome' },
  product: { recordResource: null, accessResources: ['products'], href: '/dashboard/produtos', param: 'registro', untitled: 'Produto sem nome' },
  sale: { recordResource: null, accessResources: ['sales'], href: '/dashboard/vendas', param: 'documento', untitled: 'Documento de venda' },
  contract: { recordResource: null, accessResources: ['contracts'], href: '/dashboard/vendas', param: 'contrato', untitled: 'Contrato' },
  opportunity: { recordResource: null, accessResources: ['sales'], href: '/dashboard/funil', param: 'registro', untitled: 'Oportunidade sem título' },
  // F3-C4: título do razão (`fin_documents`), com a visibilidade da API de títulos (B5) — não é mais registro de workspace.
  finance: { recordResource: null, accessResources: ['finance_receivables', 'finance_payables'], href: '/dashboard/financeiro', param: 'registro', untitled: 'Título sem descrição' },
  // FIX-O7 (P-a): pedido de compra da F5 (`purchase_orders`), dono = quem criou; a tela de Compras abre `?registro=<id do pedido>`.
  purchase: { recordResource: null, accessResources: ['purchases'], href: '/dashboard/compras', param: 'registro', untitled: 'Compra sem número' },
  // F5-H3: ordem de serviço (`service_orders`), dono = técnico ou vendedor; a tela abre pelo detalhe da OS (o navegador troca o link).
  service_order: { recordResource: null, accessResources: ['service_orders'], href: '/dashboard/ordens-de-servico', param: 'registro', untitled: 'Ordem de serviço sem número' },
  document: { recordResource: 'documents', accessResources: ['documents'], href: '/dashboard/documentos', param: 'registro', untitled: 'Documento sem título' },
  task: { recordResource: 'tasks', accessResources: ['tasks'], href: '/dashboard/tarefas', param: 'registro', untitled: 'Tarefa sem título' },
  fiscal_document: { recordResource: null, accessResources: ['fiscal'], href: '/dashboard/fiscal', param: 'registro', untitled: 'Nota fiscal' },
  conversation: { recordResource: null, accessResources: ['inbox'], href: '/dashboard/mensagens', param: 'registro', untitled: 'Conversa' },
});

/** Tipos de pessoa: levam a política de CPF ao banco e mascaram o CPF de quem não se pode editar. */
const PARTY_TYPES: ReadonlySet<SearchType> = new Set<SearchType>(['customer', 'supplier']);

/** Tipos que seguem a unidade de negócio do usuário (tarefa em workspace_records; pedido de compra da F5). */
const UNIT_SCOPED_TYPES: ReadonlySet<SearchType> = new Set<SearchType>(['task', 'purchase', 'service_order']);

/**
 * FIX-O7 (P-a): tipos do domínio novo em que o DONO do negócio vê todas as unidades (a regra da lista de pedidos de compra);
 * para qualquer outra pessoa a lista de unidades vai SEMPRE (vazia = só registros sem unidade, nunca "sem filtro").
 */
const OWNER_SEES_ALL_UNITS: ReadonlySet<SearchType> = new Set<SearchType>(['purchase', 'service_order']);

export type SearchServiceDependencies = {
  repository: SearchRepository;
  access: SearchAccessPort;
  now?: () => number;
  /** Fase atual ("nada anunciado sem funcionar"): tipo de fase futura não é consultado. Padrão: a do produto. */
  phase?: MissionPhase;
  /**
   * FIX-O15A (R4-M-01): contagens cegas ativas da empresa (Postgres: o próprio `PostgresSearchRepository`; o plugin a liga).
   * Falha FECHADA (FIX-O12B): sem a porta, quem não aprova inventário não recebe saldo de produto nenhum na busca.
   */
  blindCounts?: SearchBlindCountsPort | null;
};

export class SearchService {
  private readonly repository: SearchRepository;
  private readonly access: SearchAccessPort;
  private readonly now: () => number;
  private readonly available: readonly SearchType[];
  /** F5-H3: o saldo do produto só vale a partir da F5. */
  private readonly stockEnabled: boolean;
  private readonly blindCounts: SearchBlindCountsPort | null;

  constructor(dependencies: SearchServiceDependencies) {
    this.repository = dependencies.repository;
    this.access = dependencies.access;
    this.now = dependencies.now ?? (() => performance.now());
    const phase = dependencies.phase ?? SEARCH_CURRENT_PHASE;
    this.available = availableSearchTypes(phase);
    this.stockEnabled = searchPhaseReached(phase, SEARCH_STOCK_AVAILABLE_FROM);
    this.blindCounts = dependencies.blindCounts ?? null;
  }

  async search(input: SearchInput): Promise<SearchResponse> {
    const started = this.now();
    const query = parseSearchQuery(input.query);
    const done = (results: SearchResult[]): SearchResponse => ({ results, tookMs: Math.max(0, Math.round(this.now() - started)) });

    const access = await this.access.effectiveFor({
      tenantId: input.tenantId,
      companyId: input.companyId,
      userId: input.actorId,
      ...(input.request ? { request: input.request } : {}),
    });
    if (!access) return done([]);

    // F5-H3: saldo do produto só na fase certa e só para quem vê o estoque da empresa inteira (sem dono por registro).
    const stockVisible = this.stockEnabled && canViewCompanyStock(input.actorId, access);
    const requested = input.types ? this.available.filter((type) => input.types!.includes(type)) : [...this.available];
    const filters = requested
      .filter((type) => canViewType(input.actorId, access, type))
      .map((type) => filterFor(type, input, access, stockVisible));
    if (filters.length === 0) return done([]);

    const candidates = await this.repository.search({
      tenantId: input.tenantId,
      companyId: input.companyId,
      term: escapeLikePattern(query.term),
      compact: query.compact,
      types: filters,
      perTypeLimit: SEARCH_RESULTS_PER_TYPE,
    });

    const allowedTypes = new Set(filters.map((filter) => filter.type));
    const perType = new Map<SearchType, SearchCandidate[]>();
    for (const candidate of candidates) {
      if (!allowedTypes.has(candidate.type)) continue;
      const bucket = perType.get(candidate.type) ?? [];
      if (bucket.length >= SEARCH_RESULTS_PER_TYPE) continue;
      if (!canViewRecord(input.actorId, access, candidate)) continue;
      if (OWNER_SEES_ALL_UNITS.has(candidate.type) && !unitVisible(access, input.businessUnitIds, candidate)) continue;
      bucket.push(candidate);
      perType.set(candidate.type, bucket);
    }
    // FIX-O15A (R4-M-01): o recorte da contagem cega só é lido quando algum produto que sai traz saldo e a pessoa não aprova.
    const blind = stockVisible && (perType.get('product') ?? []).some(hasStock)
      ? await this.blindScopeFor(input, access)
      : NO_BLIND_SCOPE;
    return done(requested.flatMap((type) => (perType.get(type) ?? []).map((candidate) => toResult(candidate, input.actorId, access, stockVisible, blind))));
  }

  /**
   * FIX-O15A (R4-M-01): o recorte da contagem cega de quem pede (mesma regra de `seesBlindCounts`: o dono e quem aprova
   * inventário veem tudo). Sem a porta, quem não aprova recebe tudo oculto (falha fechada); erro da leitura sobe.
   */
  private async blindScopeFor(input: SearchInput, access: EffectiveAccess): Promise<BlindScope> {
    if (access.isOwner === true || decideAccess(input.actorId, access, { resource: 'inventory', action: 'approve' }).allowed) return NO_BLIND_SCOPE;
    if (!this.blindCounts) return HIDE_ALL_BLIND_SCOPE;
    return blindScopeOf(await this.blindCounts.companyBlindCounts({ tenantId: input.tenantId, companyId: input.companyId }));
  }
}

/** Produto com saldo em mãos vindo do banco (serviço e quem não vê o estoque não têm). */
function hasStock(candidate: SearchCandidate): boolean {
  return candidate.type === 'product' && typeof candidate.data.onHandMilli === 'number';
}

/**
 * F5-H3: o saldo é da empresa (a rota de saldos exige a empresa inteira): vê quem tem "estoque: ver" que NÃO é só dos seus (o estoque
 * não tem dono por registro; `record: {}` nega a concessão "só os seus").
 */
function canViewCompanyStock(actorId: string, access: EffectiveAccess): boolean {
  return decideAccess(actorId, access, { resource: 'inventory', action: 'view', record: {} }).allowed;
}

function canViewType(actorId: string, access: EffectiveAccess, type: SearchType): boolean {
  return TYPE_SOURCES[type].accessResources.some((resource) => decideAccess(actorId, access, { resource, action: 'view' }).allowed);
}

/** Pistas para o banco estreitar; nunca substituem a decisão por registro (canViewRecord). */
function filterFor(type: SearchType, input: SearchInput, access: EffectiveAccess, stockVisible: boolean): SearchTypeFilter {
  const filter: SearchTypeFilter = { type };
  // F5-H3: o dono soma todos os depósitos; os outros, os sem unidade e os das unidades da sessão (lista SEMPRE, mesmo vazia).
  if (type === 'product' && stockVisible) {
    filter.stock = access.isOwner === true
      ? { allUnits: true, businessUnitIds: [] }
      : { allUnits: false, businessUnitIds: [...new Set(input.businessUnitIds)].sort() };
  }
  if (type === 'finance') {
    // F3-C4: a regra da API de títulos (B5) por direção: "só os seus" por direção e escopo de centro.
    // F3-FIX5: o escopo de centro também vai por direção (antes, o de uma direção filtrava as duas).
    const visibility = titleVisibilities(input.actorId, access);
    filter.financeDirections = (['receber', 'pagar'] as const).flatMap((direction) => {
      const view = visibility[direction];
      if (!view) return [];
      return [{
        direction,
        ...(view.ownerId === undefined ? {} : { ownerId: view.ownerId }),
        ...(view.costCenterIds === 'all' ? {} : { costCenterIds: [...view.costCenterIds].sort() }),
      }];
    });
  } else if (access.isOwner !== true && onlyOwnRecords(input.actorId, access, type)) {
    filter.ownerId = input.actorId;
  }
  if (UNIT_SCOPED_TYPES.has(type) && !(OWNER_SEES_ALL_UNITS.has(type) && access.isOwner === true)) {
    filter.businessUnitIds = [...new Set(input.businessUnitIds)].sort();
  }
  if (PARTY_TYPES.has(type)) filter.documentSearch = partyDocumentSearchPolicy(input.actorId, access);
  return filter;
}

/** Em todo recurso do tipo que ele vê, só vê os próprios (todas as concessões com view são ownOnly). */
function onlyOwnRecords(actorId: string, access: EffectiveAccess, type: SearchType): boolean {
  const visible = TYPE_SOURCES[type].accessResources.filter((resource) => decideAccess(actorId, access, { resource, action: 'view' }).allowed);
  if (visible.length === 0 || !Array.isArray(access.grants)) return false;
  return visible.every((resource) => access.grants
    .filter((grant) => isObject(grant) && grant.resource === resource && Array.isArray(grant.actions) && grant.actions.includes('view'))
    .every((grant) => grant.ownOnly === true));
}

/**
 * FIX-O7 (P-a): conferência da unidade por registro (defesa em profundidade, além do filtro do banco): sem unidade é da
 * empresa (visível); com unidade, o dono vê todas e os outros só as suas. `businessUnitId` ausente ou fora do formato = fechado.
 */
function unitVisible(access: EffectiveAccess, businessUnitIds: readonly string[], candidate: SearchCandidate): boolean {
  const data = isObject(candidate.data) ? candidate.data : {};
  if (!('businessUnitId' in data)) return false;
  if (data.businessUnitId === null || access.isOwner === true) return true;
  return typeof data.businessUnitId === 'string' && businessUnitIds.includes(data.businessUnitId);
}

function canViewRecord(actorId: string, access: EffectiveAccess, candidate: SearchCandidate): boolean {
  if (candidate.type === 'finance') return canViewTitle(actorId, access, candidate);
  const source = TYPE_SOURCES[candidate.type];
  let resource: AccessResource;
  try {
    resource = source.recordResource ? accessResourceFor(source.recordResource, candidate.data) : source.accessResources[0]!;
  } catch {
    return false;
  }
  if (!source.accessResources.includes(resource)) return false;
  return decideAccess(actorId, access, { resource, action: 'view', record: recordTarget(candidate) }).allowed;
}

/**
 * F3-C4: título do razão, pela regra de `documentVisible` (B5): direção que o perfil vê; TODO o rateio em
 * centros visíveis (rateio sem centro = fora de escopo restrito); em "só os seus", o ator é dono do
 * documento ou de alguma parcela. A conta bancária não esconde o título (some só do detalhe).
 */
function canViewTitle(actorId: string, access: EffectiveAccess, candidate: SearchCandidate): boolean {
  const data = isObject(candidate.data) ? candidate.data : {};
  const direction = data.direction === 'receber' || data.direction === 'pagar' ? data.direction : undefined;
  if (!direction) return false;
  const view = titleVisibilityFor(actorId, access, direction);
  if (!view) return false;
  const centers = Array.isArray(data.costCenterIds) ? data.costCenterIds.filter((id): id is string => typeof id === 'string') : [];
  if (view.costCenterIds !== 'all') {
    const allowed = new Set(view.costCenterIds.map((id) => id.toLowerCase()));
    if (data.allocationWithoutCenter !== false || centers.length === 0 || !centers.every((id) => allowed.has(id.toLowerCase()))) return false;
  }
  if (view.ownerId === undefined) return true;
  const owners = Array.isArray(data.installmentOwnerIds) ? data.installmentOwnerIds : [];
  return data.ownerId === view.ownerId || owners.includes(view.ownerId);
}

/**
 * Dono e escopo do registro, com a MESMA regra da listagem (workspaceAccessTarget, F1-C3): dono só
 * por `data.ownerId` (sem ele, quem tem ownOnly não vê: falha fechada); conta e centro de custo por
 * `data.bankAccountId` e `data.costCenterId`. Nota fiscal e conversa trazem `ownerId` na projeção do
 * repositório (quem emitiu; atendente responsável). A busca nunca mostra mais que a lista.
 */
export function recordTarget(candidate: Pick<SearchCandidate, 'data'>): NonNullable<AccessTarget['record']> {
  const data = isObject(candidate.data) ? candidate.data : {};
  const owner = nonEmpty(data.ownerId);
  return {
    ...(owner ? { ownerId: owner } : {}),
    bankAccountId: nonEmpty(data.bankAccountId) ?? null,
    costCenterId: nonEmpty(data.costCenterId) ?? null,
  };
}

function toResult(candidate: SearchCandidate, actorId: string, access: EffectiveAccess, stockVisible: boolean, blind: BlindScope): SearchResult {
  const source = TYPE_SOURCES[candidate.type];
  const base = PARTY_TYPES.has(candidate.type) ? withPartyDocument(candidate, actorId, access) : candidate.data;
  // O saldo nunca sai sem a permissão, mesmo que o repositório o mande.
  // FIX-O15A (R4-M-01): nem durante a contagem cega do produto (em qualquer depósito da empresa) para quem não aprova.
  const blindHidden = stockVisible && hasStock(candidate) && blind.hidesCompany(candidate.id);
  const data = candidate.type === 'product' && (!stockVisible || blindHidden) && 'onHandMilli' in base ? { ...base, onHandMilli: undefined } : base;
  const { title, subtitle } = describe(candidate.type, data);
  return {
    type: candidate.type,
    id: candidate.id,
    title: title ?? source.untitled,
    subtitle: subtitle ?? null,
    href: `${source.href}?${source.param}=${encodeURIComponent(candidate.id)}`,
    ...(candidate.data.__demo === true ? { isDemo: true as const } : {}),
    ...(blindHidden ? { blindCount: true as const } : {}),
  };
}

const PARTY_ROLES: ReadonlySet<string> = new Set<PartyRole>(['customer', 'supplier', 'carrier']);

/**
 * Documento da pessoa para o subtítulo (F2-I1): CNPJ formatado; CPF por inteiro só para quem edita
 * a pessoa, mascarado (`***.456.789-**`) para os demais — o mesmo critério da ficha (F2-B3).
 */
function withPartyDocument(candidate: SearchCandidate, actorId: string, access: EffectiveAccess): Record<string, unknown> {
  const data = candidate.data;
  const kind = data.documentKind;
  const value = typeof data.documentValue === 'string' ? data.documentValue : '';
  if ((kind !== 'cpf' && kind !== 'cnpj') || value === '') return data;
  if (kind === 'cnpj') {
    return { ...data, document: `${value.slice(0, 2)}.${value.slice(2, 5)}.${value.slice(5, 8)}/${value.slice(8, 12)}-${value.slice(12, 14)}` };
  }
  const roles = Array.isArray(data.roles) ? data.roles.filter((role): role is PartyRole => typeof role === 'string' && PARTY_ROLES.has(role)) : [];
  const ownerId = typeof data.ownerId === 'string' ? data.ownerId : '';
  const masked = shouldMaskPartyDocument(actorId, access, { roles, ownerId, document: { kind: 'cpf', value } });
  return { ...data, document: masked ? maskPartyCpf(value) : `${value.slice(0, 3)}.${value.slice(3, 6)}.${value.slice(6, 9)}-${value.slice(9, 11)}` };
}

const SALES_KIND_TITLE: Readonly<Record<string, string>> = Object.freeze({ orcamento: 'Orçamento', pedido: 'Pedido', venda: 'Venda' });
/** F4-PEND-SRV (item 4): rótulo do modelo no título da nota v2. */
const FISCAL_TYPE_LABEL: Readonly<Record<string, string>> = Object.freeze({
  nfe: 'NF-e', nfce: 'NFC-e', nfse: 'NFS-e', nfse_nacional: 'NFS-e', cte: 'CT-e', cteos: 'CT-e OS', cte_simplificado: 'CT-e', mdfe: 'MDF-e', dce: 'DC-e',
  nfcom: 'NFCom', nfgas: 'NFGas',
});

const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  rascunho: 'Rascunho', enviado: 'Enviado', aprovado: 'Aprovado', recusado: 'Recusado', expirado: 'Expirado', convertido: 'Convertido',
  aberto: 'Aberto', faturado: 'Faturado', cancelado: 'Cancelado', confirmada: 'Confirmada', cancelada: 'Cancelada',
  ativo: 'Ativo', suspenso: 'Suspenso', encerrado: 'Encerrado',
});

/** F5-H3: situação da ordem de serviço como a tela mostra. */
const SERVICE_ORDER_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  aberta: 'Aberta', agendada: 'Agendada', em_execucao: 'Em execução', aguardando_aceite: 'Aguardando aceite', concluida: 'Concluída', faturada: 'Faturada', cancelada: 'Cancelada',
});

/** "Orçamento nº 12 · João da Silva" (sem pessoa: só "Orçamento nº 12"). */
function numbered(label: string | undefined, number: string | undefined, partyName: string | undefined): string | undefined {
  if (!label || !number) return undefined;
  return partyName ? `${label} nº ${number} · ${partyName}` : `${label} nº ${number}`;
}

function describe(type: SearchType, data: Record<string, unknown>): { title: string | undefined; subtitle: string | undefined } {
  const field = (name: string) => text(data[name]);
  const status = () => {
    const value = field('status');
    return value === undefined ? undefined : STATUS_LABELS[value] ?? value;
  };
  switch (type) {
    case 'customer':
    case 'supplier': {
      const name = field('name');
      return {
        title: name ?? field('tradeName') ?? field('company'),
        subtitle: (name ? field('tradeName') ?? field('company') : undefined) ?? field('email') ?? field('phone')
          ?? field('cnpj') ?? field('cpf') ?? field('document'),
      };
    }
    case 'product': {
      const sku = field('sku');
      const service = field('itemType') === 'servico' ? 'Serviço' : undefined;
      // F5-H3: saldo em mãos (milésimos inteiros do servidor), só quando o repositório mandou e a pessoa pode ver (serviço não tem).
      const onHand = data.onHandMilli;
      const stock = typeof onHand === 'number' && Number.isSafeInteger(onHand) && onHand >= 0 ? `Saldo ${formatQuantityBR(onHand)}` : undefined;
      const extra = service ?? stock;
      return { title: field('name') ?? field('title'), subtitle: sku && extra ? `${sku} · ${extra}` : sku ?? extra };
    }
    case 'service_order': {
      // F5-H3: "Ordem de serviço OS-000012" e "Cliente · Situação" (sem cliente, só a situação).
      const number = field('number');
      const status = SERVICE_ORDER_STATUS_LABELS[field('status') ?? ''];
      const party = field('partyName');
      return { title: number ? `Ordem de serviço ${number}` : undefined, subtitle: party && status ? `${party} · ${status}` : party ?? status };
    }
    case 'sale': {
      const kind = field('kind');
      const title = numbered(kind ? SALES_KIND_TITLE[kind] : undefined, field('number'), field('partyName'));
      return { title: title ?? field('title') ?? field('name'), subtitle: title ? status() : field('company') };
    }
    case 'contract': {
      const title = numbered('Contrato', field('number'), field('partyName'));
      return { title: title ?? field('title') ?? field('name'), subtitle: status() };
    }
    case 'opportunity':
      return { title: field('title'), subtitle: field('partyName') ?? field('contactName') };
    case 'finance': {
      // F3-C4: título do razão: "Descrição" e "A receber · Pessoa" (sem pessoa, só a direção).
      const side = field('direction') === 'pagar' ? 'A pagar' : field('direction') === 'receber' ? 'A receber' : undefined;
      const party = field('partyName');
      return { title: field('description') ?? field('documentNumber'), subtitle: side && party ? `${side} · ${party}` : side ?? party };
    }
    case 'purchase': {
      const number = field('number');
      return { title: field('title') ?? field('name') ?? (number ? `Compra ${number}` : undefined), subtitle: field('supplier') };
    }
    case 'fiscal_document': {
      // F4-PEND-SRV (item 4): nota v2 (com modelo) = "NF-e 1001 (série 1)"; sem número ainda = "NF-e sem número" (a referência da
      // v2 é técnica e não vai para o título). Nota antiga (sem modelo conhecido) continua "Nota <número ou referência>".
      const label = FISCAL_TYPE_LABEL[field('documentType') ?? ''];
      const number = field('number');
      const series = field('series');
      if (label && field('modelVersion') === '2') {
        return { title: number ? `${label} ${number}${series ? ` (série ${series})` : ''}` : `${label} sem número`, subtitle: field('recipient') ?? field('key') };
      }
      const fallback = number ?? field('reference');
      return { title: fallback ? `Nota ${fallback}` : undefined, subtitle: field('recipient') ?? field('key') };
    }
    case 'conversation':
      return { title: field('name'), subtitle: field('phone') };
    default:
      return { title: field('title') ?? field('name'), subtitle: undefined };
  }
}

function text(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\s+/gu, ' ');
  return trimmed === '' ? undefined : trimmed.slice(0, 160);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
