import {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  type AccessAction,
  type AccessGrant,
  type AccessResource,
  type PresetProfileKey,
} from './access.types.js';

/**
 * Perfis prontos (F1-C1; F2-A2 acrescentou os recursos da F2; F3-A1, os da F3). Fonte única da
 * matriz: as migrações 20261201110000/20261201160000 gravaram a parte da F1, a 20261202000100 a da F2
 * (a 20261202003400 tirou credit_checks do vendedor) e a 20261203000100 grava a da F3 e recria a
 * função de provisionamento com a matriz inteira (f3-recursos-de-acesso-migration.test.ts confere).
 * Recurso novo entra sempre no FIM de ACCESS_RESOURCES e no fim da lista de cada perfil. A matriz
 * não vai para o navegador: o servidor decide e o /me devolve só o acesso efetivo.
 *
 * F3-A1 — significado das ações no financeiro (vale para todas as tarefas da F3):
 * - títulos (finance_receivables/finance_payables): create lança; edit edita, baixa e reprograma;
 *   delete cancela parcela; approve estorna baixa e renegocia;
 * - bank_accounts: create faz transferência; approve estorna transferência;
 * - reconciliation: create importa extrato e concilia; edit ignora linha e mantém regras; approve
 *   desfaz conciliação;
 * - charges: create gera; edit reemite; delete cancela;
 * - payment_batches: create monta lote e lança DDA; approve aprova; edit envia lote aprovado;
 * - finance_setup: edit muda configuração (categorias, centros de custo, régua, alçadas, juros e multa
 *   padrão, DRE gerencial).
 *
 * F4-A1 — significado das ações no fiscal (vale para todas as tarefas da F4); a 20261210000100 grava:
 * - fiscal: view lista e baixa XML/PDF; create emite (venda, contrato, PDV, manual, devolução,
 *   complementar); edit carta de correção, reconsultar, reenviar e-mail; delete cancela e inutiliza;
 *   approve marca que a venda não vai ter nota pelo DZ23, ou desfaz (R27, PEND-226);
 * - fiscal_setup: view; edit muda configuração e regras; approve liga produção e emissão automática
 *   (com confirmação vinculada);
 * - fiscal_received: view; edit manifesta e dá ciência; create lança a conta a pagar sugerida.
 *
 * F5-A1 — significado das ações em compras, estoque, caixa, agenda e OS (vale para todas as tarefas da
 * F5); a 20261213000100 grava, cria os presets operador_caixa, tecnico e estoquista e recria a função:
 * - purchases: view cotações, pedidos, recebimentos; create cria cotação, pedido, recebimento e entrada
 *   por XML; edit muda rascunho e registra conferência; delete cancela pedido/recebimento em rascunho;
 *   approve aprova pedido (alçada), aceita divergência de conferência e devolve compra;
 * - inventory: view saldos, movimentos, lotes, indicadores; create movimento manual, transferência,
 *   reserva manual, ordem de produção; edit depósitos, lotes, ficha técnica, mínimo/máximo, contagem;
 *   delete cancela reserva e produção em rascunho; approve aprova inventário (ajuste) e libera bloqueio;
 * - pos: view caixa e vendas; create vende, abre turno, sangria/suprimento; edit fecha turno; delete
 *   cancela venda; approve reabre turno, aceita divergência, força fechamento com pendência offline,
 *   configura terminais e liga a venda offline; ownOnly = vendas e turnos do próprio operador;
 * - calendar: agendamentos; ownOnly = os do próprio profissional;
 * - service_orders: view; create abre OS; edit executa (checklist, fotos, apontamento, peças, aceite);
 *   delete cancela; approve fatura; ownOnly = OS em que a pessoa é o técnico OU o vendedor.
 *
 * F5-J2-FIX: a 20261213001300 dá products [view] ao operador de caixa, ao técnico e ao estoquista (leitor do Caixa,
 * serviço de mão de obra da OS, nome do produto na contagem e na conferência) e recria a função de provisionamento com a
 * matriz inteira.
 *
 * F6-A1 — significado das ações em `reports` (vale para todas as tarefas da F6); a 20261221000100 grava e recria a função:
 * - view: abrir a biblioteca e o que foi compartilhado com a empresa (cada relatório ainda exige o acesso da fonte), salvar
 *   visão privada, exportar o que vê (auditado), ver as próprias exportações e os envios de que é destinatário;
 * - create: relatório personalizado, visão e pedido de envio agendado (nasce "aguardando autorização");
 * - edit: editar o que criou (ownOnly) ou qualquer um (sem ownOnly); compartilhar com a empresa exige edit SEM ownOnly e
 *   confirmação vinculada;
 * - delete: arquivar (nunca apagar linha);
 * - approve: autorizar envio agendado (confirmação vinculada), pausar/retomar envio de outro, ver todos os agendamentos;
 * - ownOnly: só as próprias definições, visões, exportações e agendamentos. Uma concessão por recurso: o "só os seus" vale
 *   para a concessão inteira — decisão sem registro (biblioteca, DRE) continua aberta; o que foi compartilhado com a
 *   empresa é aberto pelo serviço da F6 sem passar o dono como registro.
 * Presets (decisão 14; PEND-95 aceita): dono e administrador tudo; financeiro e contador view/create/edit/delete só os seus;
 * somente_leitura view; os demais sem reports.
 *
 * FIX-PEND-89 (decisão da dona delegada ao coordenador em 22/12/2026): o atendente pronto passa a AGENDAR a OS. Agendar
 * (POST /api/service-orders/:id/schedule) exige service_orders.edit + calendar.create; o atendente já criava na agenda da
 * empresa inteira e ganha service_orders [view, edit] SEM "só os seus" (não há ação "agendar"; o "só os seus" das OS é
 * técnico OU vendedor). O Editar das OS também libera o resto da execução (ver o README da FIX-PEND-89). O técnico não
 * muda (agenda só editar: não agenda). A 20261222000300 grava e recria a função de provisionamento com a matriz inteira.
 */
export type PresetProfile = {
  readonly name: string;
  readonly isOwner: boolean;
  readonly grants: readonly Readonly<AccessGrant>[];
};

const ALL: readonly AccessAction[] = ACCESS_ACTIONS;
const VIEW_CREATE_EDIT: readonly AccessAction[] = ['view', 'create', 'edit'];
const VIEW_CREATE: readonly AccessAction[] = ['view', 'create'];
const VIEW: readonly AccessAction[] = ['view'];
const VIEW_APPROVE: readonly AccessAction[] = ['view', 'approve'];
const VIEW_EDIT: readonly AccessAction[] = ['view', 'edit'];
const VIEW_CREATE_EDIT_DELETE: readonly AccessAction[] = ['view', 'create', 'edit', 'delete'];

type GrantSpec = readonly [AccessResource, readonly AccessAction[], ownOnly?: boolean];

function preset(name: string, isOwner: boolean, specs: readonly GrantSpec[]): PresetProfile {
  const grants = specs.map(([resource, actions, ownOnly = false]) => Object.freeze({
    resource,
    // Ordem canônica de ACCESS_ACTIONS, sem repetição.
    actions: Object.freeze(ACCESS_ACTIONS.filter((action) => actions.includes(action))) as AccessAction[],
    ownOnly,
  }));
  return Object.freeze({ name, isOwner, grants: Object.freeze(grants) });
}

const READ_ONLY_EXCLUDED: ReadonlySet<AccessResource> = new Set<AccessResource>([
  'settings', 'users', 'audit', 'credit_checks', 'privacy_requests',
  // F3-A1: somente leitura nunca vê pagamento em lote nem as configurações do financeiro.
  'payment_batches', 'finance_setup',
  // F4-A1: nem as configurações fiscais.
  'fiscal_setup',
]);

const everything: GrantSpec[] = ACCESS_RESOURCES.map((resource) => [resource, ALL]);

export const PRESET_PROFILES: Readonly<Record<PresetProfileKey, PresetProfile>> = Object.freeze({
  dono: preset('Dono', true, everything),
  administrador: preset('Administrador', false, everything),
  financeiro: preset('Financeiro', false, [
    ['finance_receivables', ALL],
    ['finance_payables', ALL],
    ['bank_accounts', ALL],
    ['customers', VIEW_CREATE_EDIT],
    // F5-A1: aprova pedido de compra (alçada), aceita divergência e devolve compra; não cria compra.
    ['purchases', VIEW_APPROVE],
    // F4-A1: emite, corrige e reconsulta; não cancela nem inutiliza.
    ['fiscal', VIEW_CREATE_EDIT],
    // F6-A1: cria relatório personalizado, visão e pedido de envio só seus; não compartilha com a empresa nem autoriza envio.
    ['reports', VIEW_CREATE_EDIT_DELETE, true],
    ['audit', VIEW],
    ['documents', VIEW_CREATE],
    // F2-A2
    ['suppliers', VIEW_CREATE_EDIT],
    ['commissions', VIEW_APPROVE],
    ['credit_checks', VIEW_CREATE],
    // F3-A1
    ['charges', ALL],
    ['reconciliation', ALL],
    ['payment_batches', ALL],
    ['finance_setup', ALL],
    // F4-A1: vê as configurações fiscais; manifesta e lança as notas recebidas.
    ['fiscal_setup', VIEW],
    ['fiscal_received', VIEW_CREATE_EDIT],
    // F5-A1: vê estoque e caixa; fatura a OS (approve), sem abrir nem executar.
    ['inventory', VIEW],
    ['pos', VIEW],
    ['service_orders', VIEW_APPROVE],
  ]),
  vendedor: preset('Vendedor', false, [
    ['customers', VIEW_CREATE_EDIT],
    ['products', VIEW],
    ['sales', VIEW_CREATE_EDIT, true],
    ['inbox', VIEW_CREATE],
    ['tasks', VIEW_CREATE_EDIT],
    // F5-A1 (R-F5-05): agenda só os próprios agendamentos; mantém o Editar da F4 (remarca e cancela os seus).
    ['calendar', VIEW_CREATE_EDIT, true],
    // F2-A2: comissões só as suas. F2-FIX18 (decisão do coordenador; plano J2): sem credit_checks — vê
    // só a situação de crédito da pessoa (creditStatus, com customers.view), sem pontuação nem histórico.
    ['commissions', VIEW, true],
    // F3-A1: vê os títulos e gera cobrança só das próprias vendas.
    ['finance_receivables', VIEW, true],
    ['charges', VIEW_CREATE, true],
    // F4-A1: vê as notas das próprias vendas, sem emitir.
    ['fiscal', VIEW, true],
    // F5-A1: vende no caixa (só as próprias vendas), vê o estoque e abre OS (só as suas). R-F5-06: também fecha o
    // PRÓPRIO turno (edit, só os seus), como o operador de caixa — senão abriria um turno que não consegue fechar.
    ['pos', VIEW_CREATE_EDIT, true],
    ['inventory', VIEW],
    ['service_orders', VIEW_CREATE, true],
  ]),
  comprador: preset('Comprador', false, [
    // F5-A1: cria, edita e cancela rascunho de cotação, pedido e recebimento; não aprova (alçada).
    ['purchases', VIEW_CREATE_EDIT_DELETE],
    ['products', VIEW_CREATE_EDIT],
    // R-F5-05: mantém o Editar da F4 (mínimo/máximo, depósito e lote fazem parte de comprar); não aprova inventário.
    ['inventory', VIEW_CREATE_EDIT],
    ['customers', VIEW_CREATE_EDIT],
    ['finance_payables', VIEW_CREATE],
    // F2-A2
    ['suppliers', VIEW_CREATE_EDIT],
    // F4-A1: notas recebidas (manifesta e lança a conta a pagar sugerida).
    ['fiscal_received', VIEW_CREATE_EDIT],
  ]),
  atendente: preset('Atendente', false, [
    ['inbox', VIEW_CREATE_EDIT],
    ['customers', VIEW_CREATE_EDIT],
    ['tasks', VIEW_CREATE_EDIT],
    // R-F5-05: marca, remarca e cancela agendamentos (como na F4).
    ['calendar', VIEW_CREATE_EDIT],
    ['sales', VIEW],
    // F2-A2: recebe e registra pedidos do titular (LGPD).
    ['privacy_requests', VIEW_CREATE],
    // F5-A1: vê as OS (para informar o cliente). FIX-PEND-89 (20261222000300): Editar, para AGENDAR a OS (agendar exige
    // service_orders.edit + calendar.create). Sem "só os seus": o das OS é técnico OU vendedor, e o atendente não é nenhum.
    ['service_orders', VIEW_EDIT],
  ]),
  contador: preset('Contador', false, [
    ['finance_receivables', VIEW],
    ['finance_payables', VIEW],
    ['bank_accounts', VIEW],
    // F4-A1: carta de correção e reconsulta; não emite nem cancela.
    ['fiscal', VIEW_EDIT],
    // F6-A1: como o financeiro — relatórios, visões e pedidos de envio só seus; não compartilha nem autoriza envio.
    ['reports', VIEW_CREATE_EDIT_DELETE, true],
    ['audit', VIEW],
    ['customers', VIEW],
    ['purchases', VIEW],
    // F2-A2
    ['suppliers', VIEW],
    ['commissions', VIEW],
    // F3-A1
    ['charges', VIEW],
    ['reconciliation', VIEW],
    ['payment_batches', VIEW],
    ['finance_setup', VIEW],
    // F4-A1: edita as regras fiscais (sem approve: não liga produção nem emissão automática) e manifesta.
    ['fiscal_setup', VIEW_EDIT],
    ['fiscal_received', VIEW_EDIT],
    // F5-A1: vê estoque, caixa e OS.
    ['inventory', VIEW],
    ['pos', VIEW],
    ['service_orders', VIEW],
  ]),
  // Ver tudo, menos configurações, usuários, auditoria e, da F2, consulta de crédito (dado sensível e
  // pago) e pedidos de privacidade (dados do titular); da F3, pagamentos em lote e configurações do
  // financeiro; da F4, configurações fiscais. Da F5 vê tudo (compras, estoque, caixa, agenda e OS).
  somente_leitura: preset('Somente leitura', false, ACCESS_RESOURCES
    .filter((resource) => !READ_ONLY_EXCLUDED.has(resource))
    .map((resource): GrantSpec => [resource, VIEW])),
  // F5-A1: presets novos. Caixa vende, abre e fecha o PRÓPRIO turno (sem reabrir, cancelar venda nem aceitar
  // divergência) e consulta o estoque.
  operador_caixa: preset('Operador de caixa', false, [
    ['pos', VIEW_CREATE_EDIT, true],
    ['inventory', VIEW],
    // F5-J2-FIX: vê o catálogo (só ver, como o vendedor) — o Caixa só mostra o leitor de código e a busca de produto
    // com products.view; sem isso o operador não vendia pelo leitor. A 20261213001300 grava.
    ['products', VIEW],
  ]),
  // Técnico executa só as OS e os agendamentos em que é o profissional (sem abrir, cancelar nem faturar).
  tecnico: preset('Técnico', false, [
    ['calendar', VIEW_EDIT, true],
    ['inventory', VIEW],
    ['service_orders', VIEW_EDIT, true],
    // F5-J2-FIX: vê o catálogo (só ver, como o vendedor) — o serviço de mão de obra da OS vem de
    // GET /api/catalog/items, que exige products.view; sem isso o técnico não apontava a mão de obra.
    ['products', VIEW],
  ]),
  // Estoquista mantém o estoque (movimento, depósito, lote, contagem) e recebe compra; não aprova inventário
  // nem pedido.
  estoquista: preset('Estoquista', false, [
    ['inventory', VIEW_CREATE_EDIT],
    ['purchases', VIEW_CREATE_EDIT],
    // F5-J2-FIX: vê o catálogo (só ver, como o vendedor) — sem isso a contagem de inventário e a conferência do
    // recebimento mostravam todo item como "Produto", sem o nome.
    ['products', VIEW],
  ]),
});

/**
 * Perfil inicial pelo papel atual. O papel ATIVO do inquilino (dono/administrador) vale em toda
 * empresa do inquilino, como em effectiveMembershipRole; senão vale o papel da empresa.
 * A migração usa o mesmo mapa (conferido no teste).
 */
export const TENANT_ROLE_PRESETS: Readonly<Record<string, PresetProfileKey>> = Object.freeze({
  tenant_owner: 'dono',
  tenant_admin: 'administrador',
});

export const COMPANY_ROLE_PRESETS: Readonly<Record<string, PresetProfileKey>> = Object.freeze({
  tenant_owner: 'dono',
  company_owner: 'dono',
  tenant_admin: 'administrador',
  company_admin: 'administrador',
  manager: 'administrador',
  financial: 'financeiro',
  sales: 'vendedor',
  operator: 'atendente',
  accountant: 'contador',
  viewer: 'somente_leitura',
  lawyer: 'somente_leitura',
});

/** Papel desconhecido, de sistema ou de plataforma: menor acesso (falha fechada). */
export const FALLBACK_PRESET_KEY: PresetProfileKey = 'somente_leitura';

export function presetKeyForMembershipRole(
  activeTenantRole: string | null | undefined,
  companyRole: string | null | undefined,
): PresetProfileKey {
  if (activeTenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, activeTenantRole)) {
    return TENANT_ROLE_PRESETS[activeTenantRole]!;
  }
  if (companyRole && Object.hasOwn(COMPANY_ROLE_PRESETS, companyRole)) {
    return COMPANY_ROLE_PRESETS[companyRole]!;
  }
  return FALLBACK_PRESET_KEY;
}
