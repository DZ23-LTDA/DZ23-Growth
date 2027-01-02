/**
 * F6-FIX-TEXTOS: os textos sobre as métricas que o servidor (catálogo e relatórios) e a tela ("Sobre esta métrica") dizem com as mesmas
 * palavras. Só texto: nenhuma conta, consulta ou filtro lê este arquivo.
 *
 * `metricPeriodText`: o que o período escolhido pega em CADA métrica, conforme a data que a consulta dela usa. A base (`emissao`, `caixa`…)
 * não basta: "emissão" vale para a data da venda, o cadastro do cliente, o ganho da oportunidade e o lançamento da devolução. Métrica nova
 * sem linha aqui derruba `report-metric-texts.test.ts`.
 */

/** Cartão, vale, voucher e link do caixa nascem pagos no dia da venda, pelo valor cheio (`pos-finance-ledger.service.ts`, `card-finance.ts`). */
export const CARD_NOTE = 'Venda do caixa em cartão, vale, voucher ou link conta inteira no dia da venda, antes do repasse da maquininha: o dinheiro pode ainda não estar no banco. '
  + 'A taxa entra depois, como despesa, quando a conciliação de cartões é confirmada.';
export const PMR_CARD_NOTE = 'Venda do caixa em cartão, vale, voucher ou link conta como recebida no próprio dia da venda (0 dia), antes do repasse da maquininha: quem vende muito no cartão vê um prazo menor que o real.';
export const CARD_BALANCE_NOTE = 'Inclui o saldo da conta de cartões: a venda em cartão que a maquininha ainda não repassou já está somada aqui, mas ainda não está no banco.';
/** A data é a de `NET_REVENUE_SINCE` (`reports/library/sales-taxes.reader.ts`). */
export const SALE_TAXES_NOTE = 'Nas vendas a partir de 01/01/2027, o ICMS, o PIS e a Cofins da nota de venda saem da receita, na margem e na DRE por competência. Na DRE, sai também o crédito desses impostos nas compras, como na guia, '
  + 'e a guia que a empresa lança nas deduções não é descontada de novo, mesmo num mês seguinte. ISS e guia única do Simples só contam quando lançados no financeiro. Antes dessa data, os números ficam como foram publicados.';
/** O dia gravado na venda do caixa é o da chegada ao servidor (migração 20261222000898). */
export const OFFLINE_NOTE = 'Venda do caixa feita sem internet conta no dia em que chegou ao servidor, não no dia em que foi feita.';
export const MARGIN_NOTE = 'Atenção: a margem pode aparecer maior do que é. O faturamento inclui serviços, frete e outros custos cobrados do cliente, mas o CMV é só o custo da mercadoria. '
  + 'Se a empresa vende serviço ou cobra frete, não use este número sozinho para formar preço: veja também a Margem da mercadoria.';
/** PEND-218. O exemplo é o da pendência: 1.000,00 de mercadoria que custou 600,00, mais 1.000,00 de serviço. */
export const GOODS_MARGIN_NOTE = 'Margem da mercadoria: só o que foi vendido em produtos, sem serviço, frete nem outros custos cobrados do cliente, comparado com o custo desses produtos. '
  + 'Exemplo, sem contar imposto: R$ 1.000,00 de produtos que custaram R$ 600,00 e mais R$ 1.000,00 de serviço dão 40 % aqui e 70 % na Margem bruta gerencial.';

/** PEND-217: a data é a de `OVERDUE_BANKING_DAY_SINCE` (`reports/library/overdue-rule.ts`). */
export const OVERDUE_NOTE = 'Parcela que vence em fim de semana ou feriado bancário só conta como vencida depois do próximo dia útil, como no resumo e no financeiro. '
  + 'Isso vale nas posições a partir de 01/01/2027; as de antes continuam como foram fechadas, com a parcela vencida já no dia seguinte ao vencimento.';

/** Aviso que aparece aberto na tela, junto do número (não só nas limitações, que ficam fechadas). */
export const METRIC_NOTICES: Readonly<Record<string, string>> = Object.freeze({ margem_bruta_gerencial_bp: MARGIN_NOTE, margem_mercadoria_bp: GOODS_MARGIN_NOTE });

const SALE = 'Data da venda. Em Vendas, é a data de emissão escrita na venda, mesmo que ela tenha sido lançada em outro dia. No caixa, é o dia em que a venda chegou ao servidor.';
const NET = 'Vendas pela data da venda (no caixa, o dia em que ela chegou ao servidor), menos as devoluções pelo dia em que a nota de devolução foi lançada no financeiro.';
const MOVEMENT = 'Data do movimento: o dia em que o item entrou ou saiu do estoque.';
const RECEIPT = 'Caixa: a data do recebimento registrada no financeiro. Na venda do caixa em cartão, é o dia da venda, antes do repasse da maquininha.';
const PAYMENT = 'Caixa: a data do pagamento registrada no financeiro.';
const GOODS_IN = 'Data da entrada: o dia em que a entrada da mercadoria foi confirmada.';
const TITLE = 'Competência: a data a que o título pertence (a data de competência dele), contada dia a dia.';
const BILLING = 'Competência: o mês da cobrança, mesmo que ela seja paga depois. O período conta os meses inteiros que toca.';
const NOW = 'Retrato na hora da consulta: não muda com o período escolhido.';

const PERIOD_TEXTS: Readonly<Record<string, string>> = {
  faturamento: SALE,
  devolucoes_vendas: 'Data da devolução: o dia em que a nota de devolução foi lançada no financeiro, mesmo que a venda seja de outro período.',
  faturamento_liquido_devolucoes: NET,
  vendas_quantidade: SALE,
  ticket_medio: NET,
  total_cobrado: SALE,
  impostos_cobrados_cliente: SALE,
  comissoes_previstas: 'Data da venda: o dia de emissão da venda que gerou a comissão, mesmo que o vendedor receba depois.',
  vendas_itens_faturamento: SALE,
  vendas_itens_quantidade: SALE,
  cmv: 'Data do movimento: o dia em que a mercadoria saiu do estoque. O estorno ou a devolução conta no dia em que aconteceu.',
  cmv_saidas: 'Data do movimento: o dia em que a mercadoria saiu do estoque.',
  cmv_estornos: 'Data do movimento: o dia em que o estorno ou a devolução entrou no estoque, mesmo que a saída seja de outro período.',
  compras_pedidos_emitidos: 'Data da aprovação: o dia em que o pedido de compra foi aprovado.',
  compras_valor_pedido: 'Data da aprovação: o dia em que o pedido de compra foi aprovado.',
  compras_recebido: GOODS_IN,
  compras_quantidade_recebida: GOODS_IN,
  compras_recebimentos_quantidade: GOODS_IN,
  compras_devolvido: 'Data da devolução: o dia em que a devolução ao fornecedor foi confirmada.',
  compras_recebido_liquido: 'Cada parte no seu dia: o dia em que a entrada da mercadoria foi confirmada e o dia em que a devolução ao fornecedor foi confirmada.',
  compras_em_aberto: 'Retrato no último dia do período: o que ainda faltava chegar naquele dia.',
  contratos_receita_recorrente_mensal: 'Retrato no último dia do período: o valor mensal dos contratos que valiam naquele dia.',
  contratos_ativos: 'Retrato no último dia do período: os contratos que valiam naquele dia.',
  contratos_cancelados: 'Data do encerramento: o dia em que o contrato foi encerrado.',
  contratos_receita_recorrente_perdida: 'Data do encerramento: o dia em que o contrato foi encerrado.',
  contratos_faturado: BILLING,
  contratos_cobrancas_quantidade: BILLING,
  dre_receita_bruta: 'Competência: o mês a que a receita pertence, mesmo que seja paga depois. A DRE conta meses inteiros.',
  dre_resultado: 'Depende da base escolhida no relatório. Por competência, conta o mês a que a receita ou a despesa pertence, mesmo que seja paga depois. Por caixa, conta a data do recebimento ou do pagamento. A DRE conta meses inteiros.',
  dre_caixa_entradas: `${RECEIPT} A DRE conta meses inteiros.`,
  dre_caixa_saidas: `${PAYMENT} A DRE conta meses inteiros.`,
  fluxo_entradas_realizadas: RECEIPT,
  fluxo_saidas_realizadas: PAYMENT,
  fluxo_previsto_entradas: 'Caixa previsto: o dia em que o dinheiro deve entrar. É o vencimento; se ele cai em dia sem expediente, o próximo dia útil.',
  fluxo_previsto_saidas: 'Caixa previsto: o dia em que o dinheiro deve sair. É o vencimento; se ele cai em dia sem expediente, o próximo dia útil.',
  saldo_contas: 'Retrato no último dia do período: o saldo das contas naquele dia.',
  estoque_quantidade: 'Retrato numa data: o que havia em estoque no fim dela. É o último dia do período, ou a data da posição, se você escolher uma.',
  estoque_valor: 'Retrato numa data: o valor do estoque no fim dela. É o último dia do período, ou a data da posição, se você escolher uma.',
  estoque_custo_medio_exibido: 'Retrato numa data: o custo médio no fim dela. É o último dia do período, ou a data da posição, se você escolher uma.',
  movimentacoes_estoque_total: MOVEMENT,
  movimentacoes_estoque_entradas: MOVEMENT,
  movimentacoes_estoque_saidas: MOVEMENT,
  movimentacoes_estoque_ajustes: MOVEMENT,
  movimentacoes_estoque_quantidade_entrou: MOVEMENT,
  movimentacoes_estoque_quantidade_saiu: MOVEMENT,
  movimentacoes_estoque_quantidade_variacao: MOVEMENT,
  estoque_quantidade_movimentada: MOVEMENT,
  estoque_valor_movimentado: MOVEMENT,
  margem_bruta_gerencial_bp: 'Composta: cada parte usa a sua data (veja abaixo). Aqui, o custo da venda do caixa conta no dia da venda, junto com o faturamento dela.',
  margem_mercadoria_bp: 'Composta: cada parte usa a sua data (veja abaixo). O custo da venda do caixa conta no dia da venda, junto com a venda dela.',
  inadimplencia_bp: 'Retrato no último dia do período (ou hoje, se ele ainda não acabou), só com as parcelas que vencem dentro do período. O resumo e o financeiro mostram as vencidas de qualquer data.',
  pmr_dias: RECEIPT,
  pmp_dias: PAYMENT,
  giro_estoque: 'Data do movimento: as saídas de estoque dentro do período, comparadas com o estoque do começo e do fim dele.',
  cobertura_dias: 'Data do movimento: as saídas de estoque dentro do período, comparadas com o estoque do fim dele.',
  contacts_created: 'Data do cadastro: o dia em que o cliente foi cadastrado no DZ23.',
  operacional_clientes_novos: 'Data do cadastro: o dia em que o cliente foi cadastrado no DZ23.',
  revenue_received: RECEIPT,
  operacional_recebido: RECEIPT,
  operacional_oportunidades_ganhas: 'Data do ganho: o dia em que a oportunidade foi ganha, mesmo que ela tenha sido criada antes.',
  operacional_oportunidades_perdidas: 'Data da perda: o dia em que a oportunidade foi perdida, mesmo que ela tenha sido criada antes.',
  operacional_conversao_crm_bp: 'Data da decisão: o dia em que a oportunidade foi ganha ou perdida.',
  operacional_faturas_periodo: 'A parcela paga conta no dia do pagamento; as outras, no dia em que o título foi criado.',
  operacional_caixa_vendas: 'Dia da venda no caixa: o dia em que ela chegou ao servidor.',
  operacional_caixa_vendas_quantidade: 'Dia da venda no caixa: o dia em que ela chegou ao servidor.',
  titulos_valor: TITLE,
  titulos_quantidade: TITLE,
  titulos_em_aberto: `${TITLE} O valor é o que ainda falta receber ou pagar hoje.`,
  ...Object.fromEntries([
    'open_deals', 'receivables_open', 'tasks_open', 'automations_configured', 'saude_cliente_pontuacao', 'operacional_clientes_cadastrados',
    'operacional_oportunidades_abertas', 'operacional_funil_aberto', 'operacional_tarefas_abertas', 'operacional_tarefas_atrasadas',
    'operacional_tarefas_total', 'operacional_tarefas_concluidas', 'operacional_tarefas_alta_prioridade', 'operacional_produtos_ativos',
    'operacional_catalogo_itens', 'operacional_catalogo_produtos', 'operacional_catalogo_servicos', 'operacional_conversas_total',
    'operacional_conversas_pendentes', 'operacional_conversas_atrasadas', 'operacional_conversas_resolvidas',
    'operacional_contas_a_receber_em_aberto', 'operacional_contas_a_receber_vencidas',
  ].map((key) => [key, NOW])),
};

/** O texto de período próprio da métrica; `undefined` = chave que este arquivo não conhece (a tela usa o texto geral da base). */
export const metricPeriodText = (key: string): string | undefined => (Object.hasOwn(PERIOD_TEXTS, key) ? PERIOD_TEXTS[key] : undefined);
export const METRIC_PERIOD_KEYS: readonly string[] = Object.freeze(Object.keys(PERIOD_TEXTS));
