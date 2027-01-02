/*
 * PEND-231: o inventário do teste "mesmo número em todo lugar". Um lugar só para dizer quais números de dinheiro são comparados entre telas,
 * relatórios e arquivo exportado, e por que cada um dos outros fica de fora. `mesmo-numero.test.ts` cobra a lista contra o catálogo;
 * `mesmo-numero.integration.test.ts` compara os valores no PostgreSQL.
 */

/** Valores escritos à mão para o cenário de `mesmo-numero.integration.test.ts` (em centavos ou pontos-base). */
export const COMPARADOS = Object.freeze({
  // 856,00 (929,99 cobrados menos 73,99 de CBS e IBS) + 500,00 de serviço + 120,00 do caixa; o espelho do caixa, a cancelada e a de dezembro não contam.
  faturamento: 147_600,
  total_cobrado: 154_999,
  impostos_cobrados_cliente: 7_399,
  faturamento_liquido_devolucoes: 147_600,
  // 1.476,00 em 3 vendas.
  ticket_medio: 49_200,
  operacional_caixa_vendas: 12_000,
  // 3 peças de 30,00.
  cmv: 9_000,
  estoque_valor: 21_000,
  // (1.476,00 - 90,00) / 1.476,00.
  margem_bruta_gerencial_bp: 9_390,
  // Mercadoria: 826,00 + 120,00; (946,00 - 90,00) / 946,00.
  margem_mercadoria_bp: 9_049,
  revenue_received: 60_000,
  operacional_recebido: 60_000,
  fluxo_entradas_realizadas: 60_000,
  dre_caixa_entradas: 60_000,
  fluxo_saidas_realizadas: 30_000,
  dre_caixa_saidas: 30_000,
  // 500,00 de abertura + 600,00 - 300,00.
  saldo_contas: 80_000,
  // A parcela de 150,01 venceu no sábado 09/01. Na segunda 11/01 ainda é prevista (150,01); na terça 12/01 já é vencida, e o previsto é zero.
  fluxo_previsto_entradas: 0,
  fluxo_previsto_saidas: 0,
  receivables_open: 40_001,
  operacional_contas_a_receber_em_aberto: 40_001,
  operacional_contas_a_receber_vencidas: 15_001,
  // 150,01 vencidos de 750,01 com vencimento no período.
  inadimplencia_bp: 2_000,
  dre_receita_bruta: 100_001,
  dre_resultado: 70_001,
  comissoes_previstas: 4_280,
} as const satisfies Record<string, number>);
export type NumeroComparado = keyof typeof COMPARADOS;

/** Número de dinheiro (ou percentual) que não entra na comparação: o motivo e o teste que confere o VALOR dele. O arquivo precisa conter `cita`. */
export const FORA_DA_COMPARACAO: Readonly<Record<string, { motivo: string; teste: string; cita: string }>> = Object.freeze({
  devolucoes_vendas: { motivo: 'Precisa da nota de devolução lançada no financeiro; o cenário completo, com a DRE ao lado, está no teste dela.', teste: 'f6-vendas-devolucoes.integration.test.ts', cita: 'devolucoesCents' },
  cmv_saidas: { motivo: 'Parte do CMV: só aparece no relatório de CMV.', teste: 'f6-conferencia-relatorios.integration.test.ts', cita: 'saidasCents: 8_800' },
  cmv_estornos: { motivo: 'Parte do CMV: só aparece no relatório de CMV.', teste: 'f6-conferencia-relatorios.integration.test.ts', cita: 'estornosCents: 5_500' },
  compras_valor_pedido: { motivo: 'Só aparece no relatório de compras.', teste: 'f6-relatorio-compras.integration.test.ts', cita: 'valorPedidoCents: 100000' },
  compras_recebido: { motivo: 'Só aparece no relatório de compras e no construtor.', teste: 'f6-relatorio-compras.integration.test.ts', cita: 'entradasCents: 50000' },
  compras_devolvido: { motivo: 'Só aparece no relatório de compras.', teste: 'f6-relatorio-compras.integration.test.ts', cita: 'devolvidoCents: 10000' },
  compras_recebido_liquido: { motivo: 'Só aparece no relatório de compras.', teste: 'f6-relatorio-compras.integration.test.ts', cita: 'entradasLiquidasCents: 40000' },
  compras_em_aberto: { motivo: 'Só aparece no relatório de compras.', teste: 'f6-relatorio-compras.integration.test.ts', cita: 'emAbertoCents: 50000' },
  contratos_faturado: { motivo: 'Só aparece no relatório de contratos e no construtor.', teste: 'f6-conferencia-relatorios.integration.test.ts', cita: 'faturadoCents: 33_000' },
  contratos_receita_recorrente_mensal: { motivo: 'Contrato tem cenário próprio, com o indicador ao lado.', teste: 'juncao-w4-rota-http.integration.test.ts', cita: 'contratos_receita_recorrente_mensal: 30000' },
  contratos_receita_recorrente_perdida: { motivo: 'Só aparece no relatório de contratos.', teste: 'f6-relatorio-contratos.integration.test.ts', cita: 'receitaRecorrentePerdidaCents: 20000' },
  estoque_custo_medio_exibido: { motivo: 'Valor por linha, de exibição: não tem total para comparar.', teste: 'f6-relatorio-vendas-estoque.integration.test.ts', cita: "custoMedioExibido: '11,00'" },
  estoque_valor_movimentado: { motivo: 'Só aparece no construtor e na linha de cada movimento.', teste: 'f6-fix-catalogo.integration.test.ts', cita: 'valor_estoque: 7_200' },
  vendas_itens_faturamento: { motivo: 'Só aparece no construtor; não tem frete nem outros custos, então não é o mesmo número do faturamento.', teste: 'f6-construtor.integration.test.ts', cita: 'faturamento_liquido: 50000' },
  titulos_valor: { motivo: 'Só aparece no construtor, por data de competência.', teste: 'f6-fix-catalogo.integration.test.ts', cita: 'valor_parcelas: 85_000' },
  titulos_em_aberto: { motivo: 'Só aparece no construtor, por data de competência.', teste: 'f6-fix-catalogo.integration.test.ts', cita: 'em_aberto: 63_000' },
  operacional_funil_aberto: { motivo: 'Valor do funil: não é dinheiro da empresa.', teste: 'f6-resumo-operacional.integration.test.ts', cita: 'openValueCents: 150_000' },
  operacional_conversao_crm_bp: { motivo: 'Percentual do funil de vendas, sem dinheiro.', teste: 'f6-resumo-operacional.integration.test.ts', cita: 'conversionBp: 6667' },
});
