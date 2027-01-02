/**
 * F4-E5 (REQ-F4-011, REQ-F4-031; adendo DEC-69: REQ-F4-119): contingência e situação incerta — só as do emissor/SEFAZ.
 * Funções puras (sem relógio, banco ou rede); quem grava é o serviço de emissão (`issuance/issuance.service.ts`).
 *
 * Contingência (ONB-043; Focus: `docs_nfce-mecanismo-de-contingencia-offline.md`, K1):
 *   - `em_contingencia` só existe quando o EMISSOR informa (estado `em_contingencia` do open_notas_br v2; marca
 *     `contingencia_offline` sem `contingencia_offline_efetivada` da NFC-e na Focus). O DZ23 nunca cria contingência própria
 *     nem troca de emissor sozinho; onde o emissor não oferece contingência para o modelo, as capacidades dizem
 *     (`ModelCapabilities.contingency` vazio; a Focus explica o EPEC em `unavailableEvents`);
 *   - a modalidade (SVC, EPEC, offline), a entrada (`dhCont`) e o motivo (`xJust`) vêm do bloco `contingencia` do emissor;
 *     sem o bloco, a linha do tempo diz "modalidade não informada" (nada é deduzido de `tpEmis`);
 *   - a reconsulta (`reconsulta-fiscal`) acompanha a nota até a autorização normal; a entrada e a saída da contingência
 *     viram eventos `contingencia` na linha do tempo (uma vez cada).
 *
 * Situação incerta: sai só por reconsulta. "Existe" → o estado do emissor, sem reenviar. "Não existe" pela MESMA conexão
 * do envio (A-02, FIX-DS-D) → `erro_envio`; a reemissão dessa nota usa a MESMA referência e o MESMO corpo da primeira
 * transmissão (fora a hora da NFC-e, `resendBody`; o emissor deduplica; ONB-021: "reenvio com a mesma referência depois de a autoridade dizer que não
 * recebeu"), nunca referência nova sem consulta. Vale para:
 *   - `nao_localizada`: o emissor respondeu 404 "documento não encontrado" (não tem nada com a referência);
 *   - `reenvio_mesma_referencia`: o open_notas_br disse que a autoridade não recebeu e pediu o reenvio com a mesma referência.
 * Qualquer outro `erro_envio` (validação, certificado, recusa antes de enviar) segue a tentativa nova com referência nova.
 */
import { dhEmiAtSameOffset } from '../dh-emi.js';

import type { CanonicalFiscalStatus, DocumentKind, ProviderOutcome } from '../providers/fiscal-provider.port.js';
import type { FiscalDocumentEventResult } from '../issuance/fiscal-document.types.js';

export const CONTINGENCY_MODES = ['svc', 'epec', 'offline'] as const;
export type ContingencyMode = (typeof CONTINGENCY_MODES)[number];

/** O que o emissor disse da contingência; `null` em cada campo = não informou. */
export interface ContingencyInfo {
  mode: ContingencyMode | null;
  enteredAt: string | null;
  reason: string | null;
}

const MODE_LABEL: Readonly<Record<ContingencyMode, string>> = Object.freeze({
  svc: 'SVC (SEFAZ virtual de contingência)',
  epec: 'EPEC (evento prévio de emissão em contingência)',
  offline: 'offline',
});

const MAX_REASON = 255;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

function instant(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

/** Contingência informada pelo emissor neste resultado; `null` quando o estado não é `em_contingencia`. */
export function contingencyFromOutcome(outcome: Pick<ProviderOutcome, 'status' | 'raw'>): ContingencyInfo | null {
  if (outcome.status !== 'em_contingencia') return null;
  const raw = record(outcome.raw) ?? {};
  // Focus NFC-e: a marca documentada é a própria modalidade (offline); a documentação não traz entrada nem motivo.
  if (raw.contingencia_offline === true) return { mode: 'offline', enteredAt: null, reason: null };
  const block = record(raw.contingencia);
  if (!block) return { mode: null, enteredAt: null, reason: null };
  const mode = (CONTINGENCY_MODES as readonly unknown[]).includes(block.modalidade) ? (block.modalidade as ContingencyMode) : null;
  return { mode, enteredAt: instant(block.dhCont), reason: cleanText(block.xJust, MAX_REASON) };
}

/** Texto da entrada em contingência para a linha do tempo. */
export function contingencyEnteredMessage(info: ContingencyInfo | null): string {
  const mode = info?.mode ? `modalidade ${MODE_LABEL[info.mode]}` : 'modalidade não informada pelo emissor';
  const since = info?.enteredAt ? `, desde ${info.enteredAt}` : '';
  const reason = info?.reason ? ` Motivo informado: ${info.reason}.` : '';
  return `O emissor informou que a nota foi emitida em contingência (${mode}${since}).${reason} A nota fica "em contingência" até a `
    + 'autorização normal pela SEFAZ; o DZ23 reconsulta automaticamente e não emite de novo.';
}

/**
 * Evento `contingencia` desta transição (entrada ou saída), ou `null` quando a transição não entra nem sai da
 * contingência (inclusive a reconsulta que continua em contingência: nada é registrado de novo).
 */
export function contingencyTransitionEvent(
  before: CanonicalFiscalStatus,
  after: CanonicalFiscalStatus,
  outcome: Pick<ProviderOutcome, 'status' | 'raw'> | null,
): { result: FiscalDocumentEventResult; message: string } | null {
  if (before === after) return null;
  if (after === 'em_contingencia') {
    return { result: 'registrado', message: contingencyEnteredMessage(outcome ? contingencyFromOutcome(outcome) : null) };
  }
  if (before !== 'em_contingencia') return null;
  if (after === 'autorizada') return { result: 'sucesso', message: 'Contingência regularizada: a SEFAZ autorizou a nota pelo caminho normal.' };
  if (after === 'rejeitada' || after === 'denegada') {
    return { result: 'rejeitado', message: `A regularização da contingência terminou com a nota ${after === 'rejeitada' ? 'rejeitada' : 'denegada'} pela SEFAZ.` };
  }
  if (after === 'situacao_incerta') {
    return { result: 'situacao_incerta', message: 'O emissor deixou de confirmar a contingência: a nota ficou incerta e o DZ23 reconsulta.' };
  }
  return { result: 'processando', message: 'A regularização da contingência está sendo processada pela SEFAZ.' };
}

/* ------------------------------------------------------------------------------------------------
 * Saída da situação incerta: reenvio com a mesma referência
 * ---------------------------------------------------------------------------------------------- */

export type SameReferenceResendReason = 'nao_localizada' | 'reenvio_mesma_referencia';

/**
 * Por que esta nota em `erro_envio` pode ser reenviada com a MESMA referência (o emissor disse que não a tem ou que a
 * autoridade não a recebeu), ou `null`. Só olha o que o EMISSOR respondeu; a mesma conexão do envio e o corpo guardado
 * são conferidos pelo serviço (e o gatilho do banco confere de novo).
 */
export function sameReferenceResendReason(row: {
  status: CanonicalFiscalStatus; providerStatus: string; providerResponse?: Readonly<Record<string, unknown>> | null;
}): SameReferenceResendReason | null {
  if (row.status !== 'erro_envio') return null;
  if (row.providerStatus === 'nao_localizada') return 'nao_localizada';
  const error = record(record(row.providerResponse)?.erro);
  return error?.reenvio_mesma_referencia === true ? 'reenvio_mesma_referencia' : null;
}

/** Estados em que a nota ainda pode precisar do reenvio com a mesma referência (podem acabar em `erro_envio` elegível). */
const RESEND_PENDING: readonly CanonicalFiscalStatus[] = ['rascunho', 'enviando', 'processando', 'situacao_incerta', 'em_contingencia'];

/**
 * Retenção LGPD do corpo guardado (CPF, endereço): fica só enquanto a nota pode precisar do reenvio — pendente ou `erro_envio`
 * elegível. Em qualquer outro desfecho (autorizada, rejeitada, denegada, cancelada, `erro_envio` comum) o corpo é apagado na
 * MESMA gravação; o CHECK da migração 20261210001320 recusa o corpo fora disso.
 */
export function keepsProviderRequest(row: {
  status: CanonicalFiscalStatus; providerStatus: string; providerResponse?: Readonly<Record<string, unknown>> | null;
}): boolean {
  return RESEND_PENDING.includes(row.status) || sameReferenceResendReason(row) !== null;
}

/**
 * A SEFAZ recusa a NFC-e de emissão normal que chega mais de 5 minutos depois do `dhEmi` (NT 2026.002 v1.11, B09-40, rejeição 704). O corpo
 * guardado vai igual até 4 minutos; depois disso, só a hora muda.
 */
const RETAIL_ISSUE_HOUR_MAX_AGE_MS = 4 * 60_000;

/** O dia de emissão escrito no corpo guardado (AAAA-MM-DD, no fuso da nota); `null` = o corpo não o traz. */
export function issueDayInBody(document: Readonly<Record<string, unknown>> | null): string | null {
  const issuedAt = record(document?.identificacao)?.dhEmi;
  return typeof issuedAt === 'string' && Number.isFinite(Date.parse(issuedAt)) ? issuedAt.slice(0, 10) : null;
}

/**
 * Corpo do reenvio com a mesma referência. A referência não muda, então o emissor que já tiver a primeira transmissão recusa esta, e o
 * serviço consulta em vez de emitir outra.
 *
 * O cupom emitido antes de `startsOn` (início da Reforma) guarda a hora dele: com a data nova, o conteúdo de um regime sairia com a data do outro.
 */
export function resendBody(type: DocumentKind, document: Readonly<Record<string, unknown>>, now: Date, startsOn: string): Readonly<Record<string, unknown>> {
  const identification = record(document.identificacao);
  const issuedAt = identification?.dhEmi;
  if (type !== 'nfce' || typeof issuedAt !== 'string' || now.getTime() - Date.parse(issuedAt) <= RETAIL_ISSUE_HOUR_MAX_AGE_MS) return document;
  const dhEmi = dhEmiAtSameOffset(issuedAt, now);
  if (issuedAt.slice(0, 10) < startsOn && dhEmi.slice(0, 10) >= startsOn) return document;
  return { ...document, identificacao: { ...identification, dhEmi } };
}

export function sameReferenceResendMessage(reason: SameReferenceResendReason): string {
  const why = reason === 'nao_localizada'
    ? 'O emissor confirmou que não recebeu esta nota (documento não encontrado).'
    : 'O emissor confirmou que a autoridade não recebeu esta nota e pediu o reenvio com a mesma referência.';
  return `${why} Reenviada com a MESMA referência e o mesmo conteúdo da primeira transmissão: o emissor deduplica, sem nota em dobro.`;
}
