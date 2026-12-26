import { decideAccess } from '../access-control/access-policy.js';
import { ACCESS_RESOURCES } from '../access-control/access.types.js';
import { WORKSPACE_ACCESS_RESOURCE_MAP } from '../access-control/workspace-resource-map.js';
import { LEGACY_FINANCE_AUDIT_AREAS, isLegacyFinanceResource } from '../finance/legacy/legacy-finance-resources.js';
import { INVENTORY_COST_FIELDS, canViewCatalogCost, canViewInventoryCost } from '../inventory/ledger/cost-visibility.js';

import type { AccessResource, EffectiveAccess } from '../access-control/access.types.js';

/**
 * F1-FIX5: quem tem `audit.view` vê QUE houve a ação (quem, quando, a ação e a área), mas o
 * CONTEÚDO do evento (resumo com o nome do registro, `changes` e o id do registro) só quando o
 * perfil vê TODA aquela área — o mesmo critério da lista sem filtro (`workspaceListAccess` modo
 * `all`): dono; ou `view` sem "só os seus" e, nas áreas com escopo (financeiro, contas), sem
 * restrição de conta bancária/centro de custo. Área desconhecida: sem conteúdo (falha fechada).
 */

/** Áreas de acesso por recurso gravado na trilha (o financeiro antigo: `LEGACY_FINANCE_AUDIT_AREAS`). */
const NON_WORKSPACE_AUDIT_RESOURCES: Readonly<Record<string, readonly AccessResource[]>> = Object.freeze({
  // A trilha da própria auditoria e as sessões (entrar, sair, trocar de empresa) são de quem audita.
  audit: ['audit'],
  session: ['audit'],
  company: ['settings'],
  // F4-G2: trilha do envio da nota (nota fiscal), da configuração do envio automático e das exportações por competência.
  fiscal_document: ['fiscal'],
  fiscal_delivery_settings: ['fiscal_setup'],
  fiscal_batch_export: ['fiscal'],
  // F4-FIX-O18: título da F3 que a conferência da liquidação deixou para trás (o id é do título: notas fiscais E contas a receber).
  fiscal_settlement_link: ['fiscal', 'finance_receivables'],
  // Junção F5 onda 1: trilha dos depósitos (B1), das compras (C1: pedido, cotação e alçada) e dos terminais e do turno do
  // PDV (D1). A ordem de serviço (E1) grava `service_orders`, que já é uma área de acesso.
  inventory_locations: ['inventory'],
  purchase_orders: ['purchases'],
  purchase_quotations: ['purchases'],
  purchase_approval_rules: ['purchases'],
  pos_terminals: ['pos'],
  pos_shift_events: ['pos'],
  pos_shift_closing_lines: ['pos'],
  // Junção F5 onda 2: razão de estoque v2 (B2: movimento, estorno, componente arredondado e a conferência de saldo) e a
  // maquininha do PDV (D4). O turno (D2) grava `pos_shift_events` (acima); a agenda (E2) grava `calendar`, já uma área.
  inventory_stock_movements: ['inventory'],
  inventory_item_stock: ['inventory'],
  pos_card_transactions: ['pos'],
  // Junção F5 onda 3: recebimento de compra (C2), lotes e alertas de vencimento (B3), reserva, bloqueio e transferência (B4).
  // A venda de Vendas (B8) grava no razão (`inventory_stock_movements`, acima).
  purchase_receipts: ['purchases'],
  inventory_lots: ['inventory'],
  inventory_lot_expiry_alerts: ['inventory'],
  inventory_reservations: ['inventory'],
  inventory_blocks: ['inventory'],
  inventory_transfers: ['inventory'],
  // Junção F5 onda 4: inventário (B5), ficha técnica e produção (B6), entrada por XML e vínculo do fornecedor (C3) e a venda do
  // PDV v2 (D3: venda e cancelamento). Os valores vão em chaves `*Cents` (o corte de custo da trilha, R-F5-08, já cobre).
  inventory_counts: ['inventory'],
  inventory_bills_of_materials: ['inventory'],
  production_orders: ['inventory'],
  purchase_xml_entries: ['purchases'],
  purchase_supplier_product_links: ['purchases'],
  pos_sales: ['pos'],
  // Junção F5 onda 5: conciliação de cartões (D5): arquivo do adquirente e casamento — área da conciliação (escopo de conta).
  card_acquirer_files: ['reconciliation'],
  card_reconciliation_matches: ['reconciliation'],
  onboarding: ['settings'],
  limits: ['settings'],
  user: ['users'],
  access_profiles: ['users'],
  company_memberships: ['users'],
});

// F3-A1: cobranças, conciliação e lotes carregam conta bancária e centro de custo; perfil com escopo
// restrito não vê o conteúdo desses eventos (falha fechada; o escopo fino de cada rota é da H2).
const SCOPED_AREAS: ReadonlySet<AccessResource> = new Set([
  'finance_receivables', 'finance_payables', 'bank_accounts', 'charges', 'reconciliation', 'payment_batches',
]);

const AREA_LABELS: Readonly<Record<AccessResource, string>> = Object.freeze({
  customers: 'Clientes',
  products: 'Produtos',
  sales: 'Vendas',
  purchases: 'Compras',
  inventory: 'Estoque',
  pos: 'PDV',
  finance_receivables: 'Contas a receber',
  finance_payables: 'Contas a pagar',
  bank_accounts: 'Contas bancárias',
  fiscal: 'Notas fiscais',
  reports: 'Relatórios',
  inbox: 'Conversas',
  tasks: 'Tarefas',
  calendar: 'Agenda',
  documents: 'Documentos',
  contracts: 'Contratos',
  sofia: 'Sofia',
  settings: 'Configurações',
  users: 'Usuários e perfis',
  audit: 'Auditoria',
  suppliers: 'Fornecedores',
  commissions: 'Comissões',
  credit_checks: 'Consulta de crédito',
  data_imports: 'Importação de dados',
  privacy_requests: 'Pedidos de privacidade',
  charges: 'Cobranças',
  reconciliation: 'Conciliação bancária',
  payment_batches: 'Pagamentos em lote',
  finance_setup: 'Configurações do financeiro',
  fiscal_setup: 'Configurações fiscais',
  fiscal_received: 'Notas recebidas',
  service_orders: 'Ordens de serviço',
});

/** Áreas de acesso que o recurso do evento exige; lista vazia = desconhecido (nunca libera). */
export function auditAreasFor(resource: string): readonly AccessResource[] {
  if (Object.hasOwn(NON_WORKSPACE_AUDIT_RESOURCES, resource)) return NON_WORKSPACE_AUDIT_RESOURCES[resource]!;
  // F3-C5: eventos antigos do financeiro de workspace_records (o recurso foi cortado; a trilha fica).
  if (isLegacyFinanceResource(resource)) return LEGACY_FINANCE_AUDIT_AREAS[resource];
  if (Object.hasOwn(WORKSPACE_ACCESS_RESOURCE_MAP, resource)) {
    return [WORKSPACE_ACCESS_RESOURCE_MAP[resource as keyof typeof WORKSPACE_ACCESS_RESOURCE_MAP]];
  }
  if ((ACCESS_RESOURCES as readonly string[]).includes(resource)) return [resource as AccessResource];
  return [];
}

/** O perfil vê TODOS os registros da área (sem "só os seus" e sem escopo de conta/centro). */
function seesWholeArea(actorId: string, access: EffectiveAccess, area: AccessResource): boolean {
  if (!decideAccess(actorId, access, { resource: area, action: 'view' }).allowed) return false;
  const grants = access.grants.filter((grant) => grant.resource === area && grant.actions.includes('view'));
  if (grants.length === 0 || grants.every((grant) => grant.ownOnly === true)) return false;
  if (!SCOPED_AREAS.has(area)) return true;
  return access.scopes?.bankAccountIds === 'all' && (area === 'bank_accounts' || access.scopes?.costCenterIds === 'all');
}

/** Decide, para cada recurso do evento, se o conteúdo pode sair. Sem acesso conhecido: nada sai. */
export function auditContentVisibility(actorId: string, access: EffectiveAccess | undefined): (resource: string) => boolean {
  const cache = new Map<string, boolean>();
  return (resource) => {
    if (!access) return false;
    if (access.isOwner === true) return true;
    const known = cache.get(resource);
    if (known !== undefined) return known;
    const areas = auditAreasFor(resource);
    const visible = areas.length > 0 && areas.every((area) => seesWholeArea(actorId, access, area));
    cache.set(resource, visible);
    return visible;
  };
}

/**
 * Junção O3 (auditoria F5-O2, R-F5-08): na trilha de recurso da área do ESTOQUE, os campos de custo (valor de movimento,
 * custo médio, valor em estoque, diferença de custo — `INVENTORY_COST_FIELDS` e qualquer `*Cents`/`*Cost`) só saem para
 * quem pode ver custo (`canViewInventoryCost`). O corte é profundo (objeto dentro de `changes` também).
 */
const normalizeKey = (key: string) => key.replace(/[_\s-]/gu, '').toLowerCase();
const COST_KEYS: ReadonlySet<string> = new Set<string>([...INVENTORY_COST_FIELDS, 'originalValueCents', 'unitCostCents'].map(normalizeKey));
/**
 * FIX-F5-O3 (M6): o reconhecedor não olha caixa nem snake_case — `unit_cost`, `value_cents`, `cost`, `Cost`, `TOTALCENTS`
 * e `averageCost` são custo (terminam em "cents" ou "cost", ou estão na lista).
 */
const isCostKey = (key: string) => {
  const normalized = normalizeKey(key);
  return COST_KEYS.has(normalized) || normalized.endsWith('cents') || normalized.endsWith('cost');
};

function stripCost(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCost);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !isCostKey(key)).map(([key, inner]) => [key, stripCost(inner)]));
}

/** A pessoa pode ver custo do estoque? (mesma regra das rotas do estoque; sem acesso conhecido: não). */
export function auditInventoryCostVisible(access: EffectiveAccess | undefined): boolean {
  return canViewInventoryCost(access);
}

/** `changes` sem os campos de custo quando o evento é da área do estoque e a pessoa não pode ver custo. */
export function auditChangesForCost<T extends Record<string, [unknown, unknown]> | null>(resource: string, changes: T, costVisible: boolean): T {
  if (costVisible || changes === null || !auditAreasFor(resource).includes('inventory')) return changes;
  return Object.fromEntries(Object.entries(changes).filter(([key]) => !isCostKey(key))
    .map(([key, pair]) => [key, [stripCost(pair[0]), stripCost(pair[1])]])) as T;
}

/**
 * SEG-13: tarefa que nasceu na conversa de uma pessoa da equipe com a Sofia. Os eventos antigos guardam o texto da conversa e a
 * trilha não se altera: o texto não sai na leitura, para ninguém. A tarefa de conversa com cliente sai como foi gravada.
 */
const CONVERSATION_TEXT_KEYS: ReadonlySet<string> = new Set(['summary', 'customersummary', 'sofiasummary']);

export function auditChangesForTeamChat<T extends Record<string, [unknown, unknown]> | null>(resource: string, changes: T): T {
  if (changes === null || resource !== 'tasks' || !Array.isArray(changes.provider) || !changes.provider.includes('web_chat')) return changes;
  return Object.fromEntries(Object.entries(changes).filter(([key]) => !CONVERSATION_TEXT_KEYS.has(normalizeKey(key)))) as T;
}

/** Resumo genérico, sem conteúdo: "Registro de Vendas alterado". */
export function restrictedAuditSummary(resource: string, action: string): string {
  const areas = auditAreasFor(resource);
  const area = areas.length === 0
    ? 'outra área'
    : areas.length > 1 && areas.every((item) => item === 'finance_receivables' || item === 'finance_payables')
      ? 'Financeiro'
      : AREA_LABELS[areas[0]!];
  const verb = /(?:^|[.:_-])(?:create|created|criar)$/u.test(action)
    ? 'criado'
    : /(?:^|[.:_-])(?:delete|deleted|remove|removed|excluir)$/u.test(action)
      ? 'excluído'
      : 'alterado';
  return `Registro de ${area} ${verb}`;
}

/* ------------------------------------------------------------------------------------------------
 * FIX-O15A (R4-B-04): contagem cega na LEITURA da trilha. O alerta de validade do lote (`inventory_lot_expiry_alerts`) traz a
 * quantidade do lote (`onHandMilli`, somada em todos os depósitos) e os registros antigos traziam também ", com N em estoque"
 * no resumo. Para quem NÃO aprova inventário (o dono e quem aprova veem tudo: são quem confere a diferença), enquanto o produto
 * do lote estiver em contagem cega ativa em qualquer depósito da empresa, o resumo sai sem a quantidade e `changes` sem
 * `onHandMilli`, marcado `blindCount: true`. O resto do registro continua legível.
 * ---------------------------------------------------------------------------------------------- */

/** O recorte da contagem cega que a trilha usa (o de `plugins/inventory-blind-count.ts` serve: mesma forma). */
export interface AuditBlindScope {
  active: boolean;
  /** A quantidade da EMPRESA do produto some (ele está em contagem cega em algum depósito; depósito inteiro esconde todos). */
  hidesCompany(productId: string): boolean;
}

export const NO_AUDIT_BLIND_SCOPE: AuditBlindScope = Object.freeze({ active: false, hidesCompany: () => false });
/** Falha FECHADA (sem a porta ou erro ao ler as contagens): para quem não aprova, toda quantidade do recorte some. */
export const HIDE_ALL_AUDIT_BLIND_SCOPE: AuditBlindScope = Object.freeze({ active: true, hidesCompany: () => true });

/**
 * Recursos da trilha com quantidade de estoque que a contagem cega esconde na leitura, com as chaves (normalizadas, exatas)
 * e o tratamento do resumo de cada um.
 *   - `inventory_lot_expiry_alerts` (FIX-O15A): `onHandMilli`; resumo antigo ", com N em estoque".
 *   - `inventory_item_stock` (FIX-O16A, T-O15-01): a conferência diária de saldo grava `found`/`expected`/`difference` (nos
 *     níveis de quantidade) e os registros antigos traziam "diverge em N" no resumo. FIX-O18B (T-O17-03): nos níveis de VALOR
 *     ela grava `foundCents`/`expectedCents`/`differenceCents` — o valor em estoque da EMPRESA, que dividido pelo custo das
 *     entradas dá a quantidade contada às cegas (as outras telas já o escondem: `plugins/inventory-v2.ts`,
 *     `inventory/analytics/analytics.service.ts`). Por isso essas três chaves também saem, MESMO para quem vê custo. Evento sem
 *     nada a cortar sai como gravado.
 */
interface BlindQuantityRule {
  keys: ReadonlySet<string>;
  /** O resumo sem a quantidade (registros antigos). */
  summary(summary: string): string;
  /** Evento sem chave de quantidade e com o resumo intacto sai como gravado (sem `blindCount`). */
  onlyWhenSomethingHidden: boolean;
  /**
   * Níveis tratados todos do MESMO jeito (FIX-O17A, T-O16-01; FIX-O18B, T-O17-02): com o nível no resumo ou em `changes` (depois
   * ou antes, também dentro de objeto ou lista), o resumo vira `neutralSummary` e o valor do nível vira `neutralLevel`. Conta
   * como "algo escondido". Nenhum nível da lista pode sair diferente dos outros: a diferença já revelaria qual era.
   */
  revealingLevels?: { levels: ReadonlySet<string>; neutralLevel: string; neutralSummary: string };
}

/** Registros antigos: ", com 12,000 em estoque" no fim do resumo (formato BR, milhar com ponto). */
const LEGACY_QUANTITY_SUFFIX = /,\s*com\s+-?[\d.]+(?:,\d+)?\s+em\s+estoque(?=\.?\s*$)/u;
const ANY_QUANTITY_IN_STOCK = /\d[\d.,]*\s+em\s+estoque/u;
const BLIND_GENERIC_SUMMARY = 'Alerta de validade de lote (quantidade oculta durante a contagem cega).';
/** Registros antigos da conferência: "deposito_x_razao diverge em 37.000." (também com sinal e milhar). */
const LEGACY_RECONCILIATION_DIFFERENCE = /\s+diverge\s+em\s+[-+]?\d(?:[\d.,]*\d)?/u;
const RECONCILIATION_GENERIC_SUMMARY = 'Conferência do estoque: a quantidade não bate (oculta durante a contagem cega). Nada foi corrigido.';

const BLIND_QUANTITY_RULES: Readonly<Record<string, BlindQuantityRule>> = Object.freeze({
  inventory_lot_expiry_alerts: {
    keys: new Set(['onhandmilli']),
    summary: (summary: string) => {
      const stripped = summary.replace(LEGACY_QUANTITY_SUFFIX, '');
      return ANY_QUANTITY_IN_STOCK.test(stripped) ? BLIND_GENERIC_SUMMARY : stripped;
    },
    onlyWhenSomethingHidden: false,
  },
  inventory_item_stock: {
    // Quantidade (FIX-O16A) e valor da empresa (FIX-O18B, T-O17-03). FIX-O19A (T-O18-04): a lista dos níveis de valor do evento
    // único (`valueLevels`) e os valores de cada nível (`valueByLevel`) também saem: com dois itens, o tamanho da lista diria
    // "zero" (os dois níveis de valor só nascem juntos com a quantidade da empresa igual a zero).
    keys: new Set(['found', 'expected', 'difference', 'foundcents', 'expectedcents', 'differencecents', 'valuelevels', 'valuebylevel']),
    summary: (summary: string) => {
      const stripped = summary.replace(LEGACY_RECONCILIATION_DIFFERENCE, ' — a quantidade não bate');
      // Sobrou número (forma inesperada): resumo genérico, sem nada do registro.
      return /\d/u.test(stripped) ? RECONCILIATION_GENERIC_SUMMARY : stripped;
    },
    onlyWhenSomethingHidden: true,
    // FIX-O17A (T-O16-01): `saldo_zero_com_valor` só nasce com a quantidade da EMPRESA do produto igual a zero
    // (`stock-reconciliation.job.ts`, `findDivergences`); o nome do nível diria "zero" a quem conta às cegas.
    // FIX-O18B (T-O17-02): `empresa_x_razao_valor` entra na mesma lista. Se ele saísse como gravado, a diferença entre os dois
    // jeitos ("neutro" x "como gravado") diria o mesmo "zero". Os dois níveis de valor saem idênticos.
    revealingLevels: {
      levels: new Set(['saldo_zero_com_valor', 'empresa_x_razao_valor']),
      neutralLevel: 'valor_oculto',
      neutralSummary: 'Conferência do estoque: o valor do estoque não bate com o razão (detalhe oculto durante a contagem cega). Nada foi corrigido.',
    },
  },
});

const blindRuleOf = (resource: string): BlindQuantityRule | undefined =>
  (Object.hasOwn(BLIND_QUANTITY_RULES, resource) ? BLIND_QUANTITY_RULES[resource] : undefined);

/** O evento deste recurso pode carregar quantidade que a contagem cega esconde? */
export function auditResourceHasBlindQuantity(resource: string): boolean {
  return blindRuleOf(resource) !== undefined;
}

function stripBlindQuantity(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((inner) => stripBlindQuantity(inner, keys));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !keys.has(normalizeKey(key)))
    .map(([key, inner]) => [key, stripBlindQuantity(inner, keys)]));
}

/** Há chave de quantidade em algum nível (também dentro de objeto ou lista)? */
function hasBlindKey(value: unknown, keys: ReadonlySet<string>): boolean {
  if (Array.isArray(value)) return value.some((inner) => hasBlindKey(inner, keys));
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(([key, inner]) => keys.has(normalizeKey(key)) || hasBlindKey(inner, keys));
}

/** Algum valor (texto exato, também dentro de objeto ou lista) é um dos níveis que revelam a quantidade? */
function hasRevealingLevel(value: unknown, levels: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return levels.has(value);
  if (Array.isArray(value)) return value.some((inner) => hasRevealingLevel(inner, levels));
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some((inner) => hasRevealingLevel(inner, levels));
}

/**
 * Troca, em qualquer nível do valor, o texto de um nível que revela a quantidade pelo nível neutro. FIX-O19A (T-O18-04): uma
 * LISTA só de níveis (em qualquer chave, também `level`) vira UM texto neutro — o tamanho da lista não pode dizer quantos níveis
 * havia (dois níveis de valor juntos = quantidade zero).
 */
function maskRevealingLevel(value: unknown, levels: ReadonlySet<string>, neutral: string): unknown {
  if (typeof value === 'string') return levels.has(value) ? neutral : value;
  if (Array.isArray(value)) {
    const onlyLevels = value.length > 0 && value.every((inner) => typeof inner === 'string' && (levels.has(inner) || inner === neutral));
    return onlyLevels ? neutral : value.map((inner) => maskRevealingLevel(inner, levels, neutral));
  }
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [key, maskRevealingLevel(inner, levels, neutral)]));
}

/** O produto do evento (`changes.productId`, depois ou antes); ausente = desconhecido. */
function productOf(changes: Record<string, [unknown, unknown]> | null): string | null {
  const pair = changes?.productId;
  if (!Array.isArray(pair)) return null;
  const value = typeof pair[1] === 'string' ? pair[1] : pair[0];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * O evento como quem lê pode ver durante a contagem cega. Recurso sem quantidade, recorte inativo (`NO_AUDIT_BLIND_SCOPE`) ou
 * produto fora da contagem: o mesmo objeto. Produto em contagem na EMPRESA (`hidesCompany`; ou evento sem produto: falha
 * fechada): resumo sem a quantidade, `changes` sem as chaves de quantidade do recurso (também dentro de objeto) e
 * `blindCount: true`. Na conferência de saldo, todo nível de VALOR (`empresa_x_razao_valor` e `saldo_zero_com_valor`) sai igual:
 * resumo neutro, `changes.level` = `valor_oculto`, sem `foundCents`/`expectedCents`/`differenceCents` (FIX-O18B, T-O17-02/03) e
 * sem `valueLevels`/`valueByLevel` do evento único de valor (FIX-O19A, T-O18-04): um evento, a mesma forma, para qualquer produto.
 */
export function auditEventForBlindCount<T extends { resource: string; summary: string; changes: Record<string, [unknown, unknown]> | null }>(
  event: T, blind: AuditBlindScope): T | (T & { blindCount: true }) {
  const rule = blindRuleOf(event.resource);
  if (!blind.active || rule === undefined) return event;
  const productId = productOf(event.changes);
  if (productId !== null && !blind.hidesCompany(productId)) return event;
  const revealing = rule.revealingLevels;
  const levelHidden = revealing !== undefined
    && ([...revealing.levels].some((level) => event.summary.includes(level)) || hasRevealingLevel(event.changes, revealing.levels));
  const summary = levelHidden ? revealing!.neutralSummary : rule.summary(event.summary);
  if (rule.onlyWhenSomethingHidden && !levelHidden && summary === event.summary && !hasBlindKey(event.changes, rule.keys)) return event;
  const mask = (value: unknown) => {
    const stripped = stripBlindQuantity(value, rule.keys);
    return levelHidden ? maskRevealingLevel(stripped, revealing!.levels, revealing!.neutralLevel) : stripped;
  };
  const changes = event.changes === null ? null : Object.fromEntries(Object.entries(event.changes).filter(([key]) => !rule.keys.has(normalizeKey(key)))
    .map(([key, pair]) => [key, [mask(pair[0]), mask(pair[1])]])) as Record<string, [unknown, unknown]>;
  return { ...event, summary, changes, blindCount: true };
}

/**
 * F5-J2D (triagem I2, R-F5-08): no histórico do item do catálogo (`catalog_items`), o custo CADASTRADO (`costPriceCents`,
 * antes/depois, também dentro de objeto) só sai para quem pode ver o custo do catálogo (`canViewCatalogCost`: dono, R-F5-08
 * ou `products.edit`). O preço de venda e o resto continuam: o corte é só da chave do custo.
 */
const CATALOG_COST_AUDIT_RESOURCES: ReadonlySet<string> = new Set(['catalog_items']);
const isCatalogCostKey = (key: string) => normalizeKey(key) === 'costpricecents';

function stripCatalogCost(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCatalogCost);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !isCatalogCostKey(key)).map(([key, inner]) => [key, stripCatalogCost(inner)]));
}

/** A pessoa pode ver o custo cadastrado do catálogo? (mesma regra das rotas do catálogo; sem acesso conhecido: não). */
export function auditCatalogCostVisible(access: EffectiveAccess | undefined): boolean {
  return canViewCatalogCost(access);
}

/** `changes` sem o custo cadastrado quando o evento é de item do catálogo e a pessoa não pode ver esse custo. */
export function auditChangesForCatalogCost<T extends Record<string, [unknown, unknown]> | null>(resource: string, changes: T, catalogCostVisible: boolean): T {
  if (catalogCostVisible || changes === null || !CATALOG_COST_AUDIT_RESOURCES.has(resource)) return changes;
  return Object.fromEntries(Object.entries(changes).filter(([key]) => !isCatalogCostKey(key))
    .map(([key, pair]) => [key, [stripCatalogCost(pair[0]), stripCatalogCost(pair[1])]])) as T;
}
