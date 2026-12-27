/**
 * PEND-257: a CBS e o IBS entram ou não na base do ICMS de um estado. Quem responde é o ato do estado; sem ato, a escolha da empresa.
 * Compartilhado entre o backend e a tela. Dinheiro em centavos inteiros.
 */
export const ICMS_BASE_ANSWERS = ['dentro', 'fora'] as const;
export type IcmsBaseAnswer = (typeof ICMS_BASE_ANSWERS)[number];

export const ICMS_BASE_REASON_MIN = 10;
export const ICMS_BASE_REASON_MAX = 500;

/** O que um estado publicou, com a vigência (`validTo` exclusivo). `guidance`: orientação da Receita do estado, sem lei nem decreto; avisa e não barra nota. */
export type IcmsBaseAct = { uf: string; answer: IcmsBaseAnswer; act: string; guidance: boolean; validFrom: string; validTo: string | null };

/** Uma venda de exemplo, de `priceCents` cobrados do cliente: quanto é ICMS, quanto é CBS e IBS e quanto sobra para a empresa. */
export type IcmsBaseExampleSide = { icmsCents: number; cbsIbsCents: number; keepsCents: number };
export type IcmsBaseExample = { priceCents: number; icmsPercent: number; dentro: IcmsBaseExampleSide; fora: IcmsBaseExampleSide };

export type IcmsBaseContext = {
  /** Primeiro dia com CBS e IBS cobrados: antes dele a resposta não muda nenhuma conta. */
  startsOn: string;
  /** `false`: a empresa não cobra CBS e IBS fora do preço (Simples na guia única, MEI, imune) e não precisa escolher. */
  applies: boolean;
  /** Estados dos estabelecimentos ativos da empresa. */
  companyStates: string[];
  /** `null`: falta alíquota publicada, e nenhum número é inventado. */
  example: IcmsBaseExample | null;
};
