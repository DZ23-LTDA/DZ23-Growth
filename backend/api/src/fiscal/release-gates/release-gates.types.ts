/**
 * R27-A1 (R-27-01, R-27-05): tipos da trava de liberação da Reforma Tributária — quem pode emitir o quê para fatos a partir da data
 * do arquivo `backend/data/liberacao-fiscal/reforma-2027.json`. Regras em `release-gates.ts`.
 */
import type { DocumentKind, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalPurpose } from '../issuance/fiscal-document.types.js';

/** Contribuinte para a trava: o regime mais a opção de CBS/IBS. Perfil incoerente não vira nenhum deles (fica travado). */
export const GATE_TAXPAYERS = [
  'simples_guia_unica', 'simples_por_fora', 'simples_excesso_sublimite', 'mei', 'lucro_presumido', 'lucro_real', 'imune_isenta',
] as const;
export type GateTaxpayer = (typeof GATE_TAXPAYERS)[number];

/** O preço combinado já traz CBS/IBS (`inclui`) ou não (`sem`). Mesmos valores do `PriceTaxMode` da R27-A3. */
export const GATE_PRICE_MODES = ['inclui', 'sem'] as const;
export type GatePriceMode = (typeof GATE_PRICE_MODES)[number];

/**
 * Situações que travam mesmo com a combinação liberada, salvo se a linha disser que aceita. `emitida_depois_da_virada` (R-27-25) é a
 * operação de antes da data de início emitida a partir dela: quem a reconhece é a própria trava, pelas duas datas.
 */
export const GATE_CONDITIONS = ['ipi_ou_st_por_fora', 'contrato_atravessa_virada', 'imposto_seletivo', 'emitida_depois_da_virada'] as const;
export type GateCondition = (typeof GATE_CONDITIONS)[number];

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
  conditions: readonly GateCondition[];
}

/** Pergunta com o que já se sabe: o que falta não reprova. Serve para recusar cedo, antes de calcular e de falar com o emissor. */
export type GateScreening = Pick<GateQuestion, 'factDate' | 'issuedOn' | 'model' | 'purpose'> & Partial<Pick<GateQuestion, 'taxpayer'>>;

export type GateAnswer = { open: true } | { open: false; gateId: string; message: string; nextStep: string };

/** Uma linha de `liberacoes`, conferida na carga. */
export interface GateRelease {
  taxpayer: GateTaxpayer;
  model: DocumentKind;
  priceMode: GatePriceMode | null;
  purposes: readonly FiscalPurpose[];
  providers: readonly FiscalProviderId[];
  acceptedConditions: readonly GateCondition[];
  evidence: string;
  releasedOn: string;
}

export interface ReleaseGates {
  /** Primeiro dia (data do fato ou da emissão) em que a trava vale. */
  readonly startsOn: string;
  readonly models: readonly DocumentKind[];
  readonly releases: readonly GateRelease[];
  /** Resposta final, com tudo o que decide. */
  check(question: GateQuestion): GateAnswer;
  /** Recusa cedo: fechada = nenhuma resposta às perguntas que faltam abriria. Aberta não autoriza nada; quem autoriza é `check`. */
  screen(question: GateScreening): GateAnswer;
}