/**
 * PEND-257: a CBS e o IBS entram ou não na base do ICMS de um estado. Quem responde é o ato do estado; sem ato, a escolha da empresa.
 * Compartilhado entre o backend e a tela. Dinheiro em centavos inteiros.
 */
export const ICMS_BASE_ANSWERS = ['dentro', 'fora'] as const;
export type IcmsBaseAnswer = (typeof ICMS_BASE_ANSWERS)[number];

export const ICMS_BASE_REASON_MIN = 10;
export const ICMS_BASE_REASON_MAX = 500;

/** Por que a empresa não segue a orientação do estado. Lei e decreto não têm exceção. */
export const ICMS_BASE_EXCEPTION_KINDS = ['decisao_judicial', 'orientacao_do_contador'] as const;
export type IcmsBaseExceptionKind = (typeof ICMS_BASE_EXCEPTION_KINDS)[number];
export const ICMS_BASE_EXCEPTION_LABELS: Readonly<Record<IcmsBaseExceptionKind, string>> = { decisao_judicial: 'Decisão judicial', orientacao_do_contador: 'Orientação do contador' };
export const ICMS_BASE_CONFIRMED_BY_MIN = 3;
export const ICMS_BASE_CONFIRMED_BY_MAX = 120;

/** O aviso que acompanha toda exceção, na tela e na prévia da nota. */
export const icmsBaseExceptionRisk = (uf: string): string => `Esta exceção contraria a orientação da Receita do ${uf}. O estado pode não aceitar a conta e cobrar a diferença do ICMS, com multa e juros. `
  + 'Guarde a decisão judicial ou o parecer do contador.';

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
  /** Quem está vendo pode registrar exceção à orientação do estado (dono da empresa ou contador). */
  mayMakeException?: boolean;
  /** `null`: falta alíquota publicada, e nenhum número é inventado. */
  example: IcmsBaseExample | null;
};
