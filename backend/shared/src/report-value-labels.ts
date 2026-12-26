/**
 * FIX-J2 (J2-D7): nome em português de cada valor de lista dos relatórios, por coluna ou filtro. UMA tabela para o construtor, a tabela
 * na tela e o arquivo exportado: sem ela a pessoa lia "Importacao", "Ordem servico" e `sale_output`. Valor novo numa lista sem nome aqui
 * reprova `backend/tests/fix-j2-textos-dos-relatorios.test.ts`. Só as colunas daqui são traduzidas: nome de cliente ou de produto nunca.
 */
export const REPORT_VALUE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  direcao: { receber: 'A receber', pagar: 'A pagar' },
  situacao: {
    aberta: 'Aberta', parcial: 'Paga em parte', paga: 'Paga',
    // Situação de um indicador (J2-D11).
    calculado: 'Calculado', sem_base: 'Sem base no período', sem_acesso: 'Sem acesso', parcial_pelo_acesso: 'Parcial pelo seu acesso', indisponivel: 'Indisponível',
  },
  // Origem da venda e origem do título: o mesmo código tem o mesmo nome nas duas.
  origem: {
    manual: 'Lançamento manual', venda: 'Venda', contrato: 'Contrato', pdv: 'PDV (caixa)', comissao: 'Comissão', conciliacao: 'Conciliação bancária', dda: 'DDA',
    importacao: 'Importação', migracao: 'Sistema antigo', renegociacao: 'Renegociação', recorrencia: 'Conta fixa', agente: 'Assistente', cobranca: 'Tarifa de cobrança',
    nota_fiscal: 'Crédito de devolução (nota fiscal)', nota_recebida: 'Nota fiscal recebida', compra: 'Recebimento de compra', funil: 'Funil de vendas', ordem_servico: 'Ordem de serviço', marketplace: 'Marketplace',
  },
  tipo: {
    purchase_receipt: 'Compra', purchase_return: 'Devolução de compra', sale_output: 'Venda', sale_reversal: 'Estorno de venda', pos_sale: 'Venda no caixa',
    pos_reversal: 'Estorno de venda no caixa', transfer_out: 'Transferência (saída)', transfer_in: 'Transferência (entrada)', count_adjustment: 'Ajuste de inventário',
    production_consume: 'Consumo na produção', production_output: 'Produção', service_order_consume: 'Consumo na ordem de serviço', service_order_reversal: 'Estorno de ordem de serviço',
    entry: 'Entrada manual', output: 'Saída manual', adjustment: 'Ajuste', opening_balance: 'Saldo inicial',
  },
  periodicidade: { mensal: 'Mensal', bimestral: 'Bimestral', trimestral: 'Trimestral', semestral: 'Semestral', anual: 'Anual' },
  situacao_contrato: { rascunho: 'Rascunho', ativo: 'Ativo', suspenso: 'Suspenso', encerrado: 'Encerrado' },
  situacaoReposicao: { comprar: 'Comprar', coberto_por_pedidos: 'Coberto por pedidos', no_minimo: 'No mínimo', acima_do_minimo: 'Acima do mínimo', sem_minimo: 'Sem mínimo definido' },
});

/**
 * J2-D23: o mês de uma coluna `mes`. A linha guarda `AAAA-MM` (ordem, chave, API e IA); a tela e o arquivo escrevem `MM/AAAA`, como a
 * biblioteca. Fora desse formato o texto sai como veio.
 */
export function reportMonthLabel(value: string): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(value);
  return match ? `${match[2]}/${match[1]}` : value;
}

/** O nome do valor naquela coluna ou filtro; `undefined` quando a coluna não é de lista ou o valor não tem nome. */
export function reportValueLabel(key: string, value: string): string | undefined {
  const labels = Object.hasOwn(REPORT_VALUE_LABELS, key) ? REPORT_VALUE_LABELS[key]! : undefined;
  return labels && Object.hasOwn(labels, value) ? labels[value] : undefined;
}