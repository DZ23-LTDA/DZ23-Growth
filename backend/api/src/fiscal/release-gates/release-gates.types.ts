/**
 * R27-A1 (R-27-01, R-27-05): tipos da trava de liberação da Reforma Tributária — quem pode emitir o quê para fatos a partir da data
 * do arquivo `backend/data/liberacao-fiscal/reforma-2027.json`. Regras em `release-gates.ts`.
 */
import type { DocumentKind, FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalPurpose } from '../issuance/fiscal-document.types.js';

/** Contribuinte para a trava: o regime mais a opção de CBS/IBS. Perfil incoerente não vira nenhum deles (fica travado). */
export const GATE_TAXPAYERS = [
  'simples_guia_unica', 'simples_por_fora', 'simples_excesso_sublimite', 'mei', 'lucro_presumido', 'lucro_real', 'imune_isenta',
] as const;
export type GateTaxpayer = (typeof GATE_TAXPAYERS)[number];

/** O preço combinado já traz CBS/IBS (`inclui`) ou não (`sem`). Mesmos valores do `PriceTaxMode` da R27-A3. */
export const GATE_PRICE_MODES = ['inclui', 'sem'] as const;
export type GatePriceMode = (typeof GATE_PRICE_MODES)[number];

/** Situações que travam mesmo com a combinação liberada, salvo se a linha disser que aceita. */
export const GATE_CONDITIONS = ['ipi_ou_st_por_fora', 'contrato_atravessa_virada', 'imposto_seletivo'] as const;
export type GateCondition = (typeof GATE_CONDITIONS)[number];

/**
 * R27-JAN (R-27-28, R-27-31): operação de antes da data de início com documento emitido a partir dela. Cada uma tem liberação própria, em
 * `liberacoesOperacaoAnterior`: liberar uma não abre as outras nem os fatos novos, e linha de `liberacoes` não abre nenhuma delas.
 */
export const GATE_LATE_OPERATIONS = ['devolucao', 'complementar', 'nota_tardia'] as const;
export type GateLateOperation = (typeof GATE_LATE_OPERATIONS)[number];

export interface GateQuestion {
  /** Data do FATO (AAAA-MM-DD, no fuso do estabelecimento). Na devolução e na complementar, a da nota original. Nunca o relógio. */
  factDate: string;
  /** Dia em que a nota sai (AAAA-MM-DD, no fuso do estabelecimento): quem pergunta lê o relógio dele (R-27-25). */
  issuedOn: string;
  /** `null` = o perfil não diz com clareza quem é o contribuinte: travado. */
  taxpayer: GateTaxpayer | null;
  model: DocumentKind;
  /** `null` = quem chama não sabe o modo. Só passa onde o modo não muda nada (Simples na guia única e MEI). */
  priceMode: GatePriceMode | null;
  purpose: FiscalPurpose;
  provider: FiscalProviderId;
  /** Ambiente em que a nota sai. Produção só abre com a prova oficial na linha (`GateProduction`). */
  environment: FiscalEnvironment;
  conditions: readonly GateCondition[];
  /**
   * Dia, no fuso do estabelecimento, em que o SERVIDOR gravou a operação: é o que prova que ela é de antes, e não a data digitada. Só decide a
   * nota tardia. `null` = nada prova. Ausente: na resposta final, o mesmo que `null`; na recusa cedo, ainda não se sabe.
   */
  recordedOn?: string | null;
  /** Emissão sem uma pessoa para conferir: a nota tardia não sai assim. */
  automatic?: boolean | undefined;
}

/** Pergunta com o que já se sabe: o que falta não reprova. Serve para recusar cedo, antes de calcular e de falar com o emissor. */
export type GateScreening = Pick<GateQuestion, 'factDate' | 'issuedOn' | 'model' | 'purpose'> & Partial<Pick<GateQuestion, 'taxpayer' | 'environment' | 'recordedOn' | 'automatic'>>;

export type GateAnswer = { open: true } | { open: false; gateId: string; message: string; nextStep: string };

/** O que a linha diz da prova que abre a produção. O repositório é público: nada aqui identifica a empresa. Prova de simulação não serve: a carga recusa. */
export interface GateProduction {
  /** SHA-256 do arquivo do retorno da autoridade, guardado fora do repositório. */
  digest: string;
  uf: string;
  /** Mês da aprovação (AAAA-MM). */
  month: string;
  ownerApprovedOn: string;
}

/** Um retorno da autoridade lido na partida (`homologation-replies.ts`). Não vai para log, resposta nem banco. */
export interface OfficialReply {
  digest: string;
  text: string;
}

/** Linha que pede produção e continua fechada. `missing` diz o que falta, sem valor do retorno. */
export interface UnprovenRelease {
  /** A linha no arquivo: `liberacoes[0]`. */
  at: string;
  taxpayer: GateTaxpayer;
  model: DocumentKind;
  missing: string;
}

/** Uma linha de `liberacoes`, conferida na carga. Abre simulação e homologação; produção, só com `production` (`null` também quando o retorno não confere). */
export interface GateRelease {
  taxpayer: GateTaxpayer;
  model: DocumentKind;
  priceMode: GatePriceMode | null;
  purposes: readonly FiscalPurpose[];
  providers: readonly FiscalProviderId[];
  acceptedConditions: readonly GateCondition[];
  /** Último dia do fato que a linha abre; `null` = sem fim. */
  factUntil: string | null;
  evidence: string;
  releasedOn: string;
  production: GateProduction | null;
}

/** Uma linha de `liberacoesOperacaoAnterior`, conferida na carga. Sem modo de preço: a operação de antes não tem CBS e IBS por fora. */
export interface GateLateRelease {
  operation: GateLateOperation;
  taxpayer: GateTaxpayer;
  model: DocumentKind;
  providers: readonly FiscalProviderId[];
  acceptedConditions: readonly GateCondition[];
  evidence: string;
  releasedOn: string;
  production: GateProduction | null;
  /** Último dia de emissão que a linha abre. */
  validUntil: string;
}

export interface ReleaseGates {
  /** Primeiro dia (data do fato ou da emissão) em que a trava vale. */
  readonly startsOn: string;
  readonly models: readonly DocumentKind[];
  readonly releases: readonly GateRelease[];
  readonly lateReleases: readonly GateLateRelease[];
  readonly unproven: readonly UnprovenRelease[];
  /** Resposta final, com tudo o que decide. */
  check(question: GateQuestion): GateAnswer;
  /** Recusa cedo: fechada = nenhuma resposta às perguntas que faltam abriria. Aberta não autoriza nada; quem autoriza é `check`. */
  screen(question: GateScreening): GateAnswer;
}