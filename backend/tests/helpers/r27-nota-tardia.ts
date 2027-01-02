type Linha = Record<string, unknown>;

/** Nota de venda de mercadoria de antes da virada, emitida depois. Linhas de memória: o arquivo entregue é do coordenador e não muda com os testes. */
export const LINHAS_NOTA_TARDIA: readonly Linha[] = ['simples_guia_unica', 'simples_por_fora', 'mei', 'lucro_presumido', 'lucro_real'].flatMap((contribuinte) =>
  ['nfe', 'nfce'].map((modelo) => ({ operacao: 'nota_tardia', contribuinte, modelo, emissores: ['open_notas_br'], evidencia: 'evidencias/R27/SINTETICO', liberadoEm: '2027-01-02',
    validaAte: '2027-02-28' })));

/** Para o `vi.mock` do arquivo de liberação: o entregue, com as linhas da nota tardia no lugar das que ele tiver e sem nenhuma de venda de 2027. */
export function comNotaTardia({ default: file }: { default: Linha }, linhas: readonly Linha[] = LINHAS_NOTA_TARDIA): { default: Linha } {
  const outras = (file.liberacoesOperacaoAnterior as Linha[]).filter((linha) => linha.operacao !== 'nota_tardia');
  return { default: { ...file, liberacoes: [], liberacoesOperacaoAnterior: [...outras, ...linhas] } };
}
