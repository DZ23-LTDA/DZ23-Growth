/**
 * F4-D3b: regras de teste do simulador v2 pelo FINAL da `referencia` (adendo DEC-69, D3b):
 *   ...REJ      rejeitado (rejeição SINTÉTICA, cStat 999)
 *   ...DENEG    denegado (uso denegado, cStat 302 SINTÉTICO) — o número fica consumido (lacuna na série)
 *   ...PROC     processando até a 2ª reconsulta, depois autorizado
 *   ...LENTO    autoriza e responde só depois do atraso (padrão 20 s)
 *   ...QUEDA    autoriza e fecha a conexão sem responder (o pedido chegou)
 *   ...AMBIGUO  504 AUTORIZADOR_TIMEOUT com `pode_ter_sido_processada: true`; a reconsulta diz que a autoridade não
 *               recebeu e libera o reenvio com a MESMA referência (mesmo número e mesma chave)
 *   ...CONTING  em_contingencia (com o bloco `contingencia`: modalidade, dhCont, xJust); autoriza na 2ª reconsulta. Só
 *               nos modelos que têm contingência (ONB-043); nos outros, a regra não inventa contingência (autoriza)
 *   ...PERDIDO  (F4-E5) o 1º pedido cai antes de o serviço registrar (nada fica guardado); a consulta diz "não encontrado"
 *               e o reenvio com a MESMA referência é emitido normalmente
 *
 * F4-E5: `forcarRegra(referência, regra)` vale como se a regra fosse o sufixo da referência (a referência da D4 é
 * determinística, o teste não escolhe o final).
 */
export const REGRAS_TESTE = ['DENEG', 'REJ', 'PROC', 'LENTO', 'QUEDA', 'AMBIGUO', 'CONTING', 'PERDIDO'] as const;
export type RegraTeste = (typeof REGRAS_TESTE)[number];

export function regraDaReferencia(referencia: string, forcadas?: ReadonlyMap<string, RegraTeste>): RegraTeste | null {
  const forcada = forcadas?.get(referencia);
  if (forcada) return forcada;
  const upper = referencia.toUpperCase();
  return REGRAS_TESTE.find((regra) => upper.endsWith(regra)) ?? null;
}
