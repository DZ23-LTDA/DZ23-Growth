/**
 * F4-D2 + F4-FOCUS-PONTE: adaptador da Focus NFe para a porta v2 (`FiscalProviderClientV2`, D1). Usa o cliente HTTP de
 * `fiscal-focus/focus-nfe.client.ts` (hosts oficiais, 15 s, `redirect: 'error'`, limite de resposta, sanitização) e
 * devolve SEMPRE estado canônico por `mapProviderStatus` (status só da fonte, prova do catálogo único por modelo).
 *
 * A Focus é a PONTE do DZ23 (DEC-69 + decisão da dona de 10/12/2026): emite tudo o que a documentação oficial dela
 * oferece, escolhida por estabelecimento e por modelo no perfil fiscal; o `open_notas_br` continua o padrão. Caminhos da
 * API v2 conferidos na documentação pública (`evidencias/F04/K1/fontes/focus-doc-api/` e
 * `evidencias/F04/FOCUS-PONTE/fontes/focus-doc-api/`):
 *   emitir        POST   /v2/{nfe|nfce|nfse|nfsen|cte|cte_os|cte_simp|mdfe|dce|nfcom|nfgas}?ref=REF
 *   consultar     GET    /v2/{nfe|nfce|nfse|nfsen|cte|mdfe|dce|nfcom|nfgas}/REF  (CT-e OS e simplificado: /v2/cte;
 *                        NF-e, NFC-e e CT-e com `completa=1`: protocolo)
 *   cancelar      DELETE /v2/{...}/REF  {justificativa}
 *   CC-e          POST   /v2/nfe/REF/carta_correcao {correcao} · /v2/cte/REF/carta_correcao {grupo/campo/valor}
 *   MDF-e         POST   /v2/mdfe/REF/{encerrar|inclusao_condutor|inclusao_dfe}
 *   inutilizar    POST   /v2/{nfe|nfce}/inutilizacao
 *   recebidas     GET    /v2/nfes_recebidas?cnpj=&versao= · manifestar POST /v2/nfes_recebidas/CHAVE/manifesto
 *   gatilhos      GET    /v2/hooks (saúde: lista, não emite, não gera custo)
 *   XML e PDF     no `caminho_*` que a própria consulta devolve (relativo no host da API, com token; absoluto no
 *                 armazenamento público de arquivos da Focus, sem token — `FocusNfeClient.downloadFile`).
 *
 * Corpo: NF-e, NFC-e e NFS-e chegam no documento interno do DZ23 (`dz23-documento-fiscal/1`, compositor da C5) e são
 * traduzidos em `focus/translate/*` para o formato próprio da Focus (`toFocusPayload`, D2); os demais modelos chegam no
 * ENVELOPE do contrato v2 (o mesmo que os compositores montam para o `open_notas_br`) e são traduzidos em
 * `focus/models/*` — trocar de emissor é só configuração.
 *
 * Prova (R-F4-04, catálogo único): NF-e/NFC-e só "autorizada" com protocolo de 15 dígitos (consulta `completa=1`);
 * CT-e, CT-e OS, CT-e Simplificado, MDF-e, DC-e, NFCom e NFGás com o bloco `prova` (chave, nProt, cStat, tpAmb,
 * dhRecbto) montado do `protocolo` da consulta completa do CT-e ou do `infProt` do XML autorizado guardado pela própria
 * Focus; "cancelada"/evento "registrado" só com o protocolo do EVENTO lido do XML do evento (`retEvento*`). Sem prova:
 * situação incerta ou `cancelamento_pendente` (a reconsulta conclui).
 *
 * Fora (sem documentação oficial ou fora do que a Focus devolve): DANFSe (host externo), PDF da NFC-e (HTML), protocolo
 * do cancelamento da NFS-e, eventos listados em `capabilities().byModel[*].unavailableEvents` com o motivo.
 *
 * Ambiente → host: `producao` → api.focusnfe.com.br; `homologacao` → homologacao.focusnfe.com.br; `simulacao` → só o
 * simulador local (FISCAL_SIMULATOR=on, loopback, nunca em produção), sempre `authority = 'simulador'`.
 */

import { decimalStringToCents } from '../../../../../shared/src/fiscal-math.js';
import { FISCAL_MODEL_INFO } from '../../../../../shared/src/fiscal-document-models.js';
import { FiscalFocusError } from '../../../fiscal-focus/fiscal-focus.errors.js';
import {
  FOCUS_TIMEOUT_MS,
  FocusNfeClient,
  isFocusSimulatorUrl,
  type FocusExchangeRequest,
  type FocusExchangeResponse,
} from '../../../fiscal-focus/focus-nfe.client.js';
import { tryParseFiscalXmlTree } from '../../archive/xml-inspector.js';
import { MANIFEST_UF_IBGE } from '../../manifest/manifest.types.js';
import type { FiscalProviderCredential } from '../../../fiscal-focus/fiscal-focus.types.js';
import type { FiscalXmlNode, FiscalXmlTree } from '../../archive/xml-inspector.js';
import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalEnvironment,
  FiscalProviderClientV2,
  ManifestKind,
  ModelCapabilities,
  ProviderCapabilities,
  ProviderContext,
  ProviderDocument,
  ProviderEventKind,
  ProviderEventOutcome,
  ProviderHealth,
  ProviderOutcome,
  ProviderRejection,
  ProviderWebhookNotice,
  ReceivedSummary,
} from '../fiscal-provider.port.js';
import { MANIFEST_KINDS } from '../fiscal-provider.port.js';
import { ProviderError, isProviderError, type FiscalProviderErrorCode } from '../provider-errors.js';
import {
  assertEnvironmentAuthority,
  authorityFor,
  focusNfseNacionalAccessKey,
  focusNfseNacionalProcessedAt,
  isFocusProofBlockKind,
  isValidAccessKey,
  mapProviderStatus,
} from '../status-mapping.js';
import { isContractEnvelope, openFocusEnvelope, type FocusTranslationContext } from './focus-envelope.js';
import { FocusPayloadError, toFocusPayload, type FocusDocumentInput } from './focus-payload.mapper.js';
import { verifyFocusWebhook, type FocusWebhookConfig } from './focus-webhook.js';
import { FOCUS_ENVELOPE_TRANSLATORS } from './models/index.js';
import { dz23EmitterCnpj, translateDz23ToFocus } from './translate/index.js';
import { isDz23FiscalDocument } from '../translation/dz23-document.js';

export const FOCUS_PRODUCTION_URL = 'https://api.focusnfe.com.br';
export const FOCUS_HOMOLOGATION_URL = 'https://homologacao.focusnfe.com.br';

/** Rota de EMISSÃO de cada modelo (documentação oficial da Focus). */
export const FOCUS_EMIT_PATH: Readonly<Record<DocumentKind, string>> = Object.freeze({
  nfe: 'nfe',
  nfce: 'nfce',
  nfse: 'nfse',
  nfse_nacional: 'nfsen',
  cte: 'cte',
  cteos: 'cte_os',
  cte_simplificado: 'cte_simp',
  mdfe: 'mdfe',
  dce: 'dce',
  nfcom: 'nfcom',
  nfgas: 'nfgas',
});

/** Rota de consulta, cancelamento e eventos ("a consulta, o cancelamento e a carta de correção usam /cte/{referencia}"). */
const RESOURCE_PATH: Readonly<Record<DocumentKind, string>> = Object.freeze({
  ...FOCUS_EMIT_PATH,
  cteos: 'cte',
  cte_simplificado: 'cte',
});

/** Consulta com `completa=1` (traz o protocolo da autorização). */
const COMPLETE_CONSULT: ReadonlySet<DocumentKind> = new Set(['nfe', 'nfce', 'cte', 'cteos', 'cte_simplificado']);
/** Formato próprio da Focus (`toFocusPayload`); os outros modelos só no envelope do contrato. */
const LEGACY_PAYLOAD_KINDS: ReadonlySet<DocumentKind> = new Set(['nfe', 'nfce', 'nfse']);

/** Campo do DANFE/DACTE/DAMDFE/DACE em PDF devolvido pela consulta de cada modelo com prova em bloco. */
const PDF_FIELD: Readonly<Partial<Record<DocumentKind, string>>> = Object.freeze({
  cte: 'caminho_dacte',
  cteos: 'caminho_dacte',
  cte_simplificado: 'caminho_dacte',
  mdfe: 'caminho_damdfe',
  dce: 'caminho_dace',
  nfcom: 'caminho_danfe',
  nfgas: 'caminho_danfgas',
});

/** Tag da chave no `infProt` do XML autorizado de cada modelo (leiautes oficiais). */
const PROT_KEY_TAG: Readonly<Partial<Record<DocumentKind, string>>> = Object.freeze({
  cte: 'chCTe',
  cteos: 'chCTe',
  cte_simplificado: 'chCTe',
  mdfe: 'chMDFe',
  dce: 'chDCe',
  nfcom: 'chNFCom',
  nfgas: 'chNFGas',
});

/**
 * FIX-O10 (4): raiz de processo e grupo do protocolo de autorização de cada modelo (leiautes oficiais: `procCTe`,
 * `procCTeOS`, `procCTeSimp`, `procMDFe`, `procDCe`, `procNFCom`, `procNFGas`). O `infProt` que prova a autorização é
 * `<raiz>/<prot>/infProt`.
 */
const PROT_GROUP: Readonly<Partial<Record<DocumentKind, { root: string; prot: string }>>> = Object.freeze({
  cte: { root: 'cteProc', prot: 'protCTe' },
  cteos: { root: 'cteOSProc', prot: 'protCTe' },
  cte_simplificado: { root: 'cteSimpProc', prot: 'protCTe' },
  mdfe: { root: 'mdfeProc', prot: 'protMDFe' },
  dce: { root: 'dceProc', prot: 'protDCe' },
  nfcom: { root: 'nfcomProc', prot: 'protNFCom' },
  nfgas: { root: 'nfgasProc', prot: 'protNFGas' },
});

/** Código do evento no leiaute (MOC CT-e 4.00 e MDF-e 3.00b: tabela de eventos). */
const EVENT_TYPE = Object.freeze({
  cancelamento: '110111',
  carta_correcao: '110110',
  encerramento: '110112',
  inclusao_condutor: '110114',
  inclusao_dfe: '110115',
} as const);

const REFERENCE_PATTERN = /^[A-Za-z0-9_-]{1,100}$/u;
const PROTOCOL_PATTERN = /^\d{15}$/u;
/** cStat de evento registrado (MOC 7.0 item 5.2) e de inutilização homologada (102). */
const EVENT_REGISTERED_SEFAZ = new Set(['135', '136', '155']);
const VOID_REGISTERED_SEFAZ = new Set(['102']);
/**
 * FIX-DS-B (B-02): recusas da inutilização que dizem "a faixa já está inutilizada" (MOC 7.0, tabela 5-12: I07 → 563 "Já existe
 * pedido de Inutilização com a mesma faixa"; I07a → 256 "Uma NF-e da faixa já está inutilizada"). A Focus as repassa em
 * `status_sefaz` com `status: erro_autorizacao` (`reference_inutilizar_numeracao.md`). Nunca é recusa simples.
 */
const VOID_ALREADY_SEFAZ = new Set(['563', '256']);
/** Duplicidade de evento (MOC 7.0: 573): o evento pode já existir; nunca é recusa simples. */
const EVENT_DUPLICITY_SEFAZ = new Set(['573']);
/**
 * Códigos da Focus para "esta referência já existe": 422 da NF-e (`reference_emitir_nfe.md`) e 409 do CT-e/MDF-e
 * (`reference_emitir_cte.md`, `reference_emitir_mdfe.md`). A verdade fica na consulta.
 */
const ALREADY_EXISTS_CODES = new Set([
  'already_processed', 'pending_operation', 'cte_em_processamento', 'cte_ja_autorizado', 'mdfe_em_processamento', 'mdfe_ja_autorizado',
]);
/** "Não encontrada" (a documentação da NFGás grafa com acento). */
const NOT_FOUND_CODES = new Set(['nao_encontrado', 'não_encontrado']);
const AUTHORIZED_STATUSES = new Set(['autorizado', 'autorizada']);
const CANCELLED_STATUSES = new Set(['cancelado', 'cancelada']);
/** Campos do corpo que não entram em `raw`: a requisição completa (dados de terceiros) volta só no XML. */
const RAW_EXCLUDED_KEYS = new Set(['requisicao_nota_fiscal', 'requisicao']);
const UF_BY_CODE: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(Object.entries(MANIFEST_UF_IBGE).map(([uf, code]) => [code, uf])));

/** Nome oficial do município (tabela IBGE do DZ23), no escopo da empresa e na data do documento. */
export interface FocusCityNames {
  nameOf(scope: { tenantId: string; companyId: string }, cityIbge: string, on: string): Promise<string | null>;
}

const NO_CITY_NAMES: FocusCityNames = { nameOf: async () => null };

export interface FocusProviderAdapterOptions {
  /** Cliente HTTP; padrão: um `FocusNfeClient` no modo simulador só se `simulatorUrl` vier. */
  client?: FocusNfeClient;
  /** URL do simulador local (FISCAL_SIMULATOR=on). Sem ela, `simulacao` responde NOT_CONNECTED. */
  simulatorUrl?: string | null;
  webhook?: FocusWebhookConfig | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  nodeEnv?: string;
  /** Relógio só para o cartão de saúde (`checkedAt`, latência). */
  now?: () => number;
  /** Nomes de município que a Focus exige no corpo (CT-e, MDF-e...). Sem a fonte, o tradutor recusa com o código. */
  cityNames?: FocusCityNames;
}

interface CallContext {
  ctx: ProviderContext;
  credential: FiscalProviderCredential;
}

function rejection(code: string, message: string): ProviderRejection {
  return { code: code.slice(0, 60), message: message.slice(0, 500) };
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function rawOf(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !RAW_EXCLUDED_KEYS.has(key)));
}

/**
 * FIX-CODEX-O6 (C6): campos que só o ADAPTADOR monta, das fontes previstas por modelo (bloco `protocolo` da consulta completa,
 * `infProt` do XML autorizado, `retEvento*` do XML do evento). Vindos no JSON da Focus, nunca valem: saem na chegada.
 */
const INTERNAL_PROOF_KEYS: ReadonlySet<string> = new Set(['prova', 'prova_evento', 'prova_divergente', 'divergencia_identidade', 'consulta_contraditoria']);

function withoutInternalProof(response: FocusExchangeResponse): FocusExchangeResponse {
  const payload = response.payload;
  if (!Object.keys(payload).some((name) => INTERNAL_PROOF_KEYS.has(name))) return response;
  return { ...response, payload: Object.fromEntries(Object.entries(payload).filter(([name]) => !INTERNAL_PROOF_KEYS.has(name))) };
}

/** FIX-CODEX-O6 (C10): bloco `prova` com todas as tags da autorização (chave, nProt, cStat, tpAmb, dhRecbto). */
function isCompleteProof(prova: Record<string, string> | null): prova is Record<string, string> {
  return prova !== null && ['chave', 'nProt', 'cStat', 'tpAmb', 'dhRecbto'].every((name) => typeof prova[name] === 'string' && prova[name] !== '');
}

/** CNPJ (14) ou CPF (11, como "000" + CPF na chave) do emitente na forma da chave de acesso. */
function emitterInKey(emitter: string): string {
  const value = emitter.trim().toUpperCase();
  return value.length === 11 ? `000${value}` : value;
}

/** Chave da nota sem o prefixo do modelo que a Focus põe no corpo ("NFe…", "CTe…", "MDFe…"). */
function bareKey(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  return /^[A-Za-z]{2,6}(?=[0-9A-Z]{44}$)/u.test(raw) ? raw.replace(/^[A-Za-z]{2,6}/u, '') : raw;
}

/**
 * FIX-CODEX-O6 (C4): a resposta é desta nota? A referência devolvida (quando vem) tem de ser a pedida; o CNPJ do emitente
 * (corpo e chave de acesso: posições 7–20 da chave de 44; 10–23 da chave de 50 da NFS-e Nacional) tem de ser o do
 * estabelecimento. Devolve o que divergiu (vazio = confere).
 */
function identityMismatches(payload: Record<string, unknown>, reference: string, emitterCnpj: string, accessKey: string | undefined): string[] {
  const problems: string[] = [];
  const returned = text(payload.ref);
  if (returned !== undefined && returned !== reference) problems.push('referencia');
  const emitter = emitterInKey(emitterCnpj);
  const declared = text(payload.cnpj_emitente) ?? text(payload.cnpj_prestador);
  if (declared !== undefined && emitterInKey(declared) !== emitter) problems.push('emitente');
  if (accessKey !== undefined) {
    const inKey = accessKey.length === 44 ? accessKey.slice(6, 20) : accessKey.length === 50 ? accessKey.slice(9, 23) : null;
    if (inKey === null || inKey.toUpperCase() !== emitter) problems.push('chave');
  }
  return problems;
}

function errorMessage(payload: Record<string, unknown>): ProviderRejection {
  const first = Array.isArray(payload.erros) ? record(payload.erros[0]) : undefined;
  const code = text(payload.status_sefaz) ?? text(first?.codigo) ?? text(payload.codigo) ?? 'erro';
  const message = text(payload.mensagem_sefaz) ?? text(first?.mensagem) ?? text(payload.mensagem)
    ?? 'O provedor fiscal recusou o pedido sem informar o motivo.';
  return rejection(code, message);
}

/** Texto do primeiro descendente com o nome (1 a 64 caracteres, sem espaços nas pontas); senão `undefined`. */
function xmlTag(tree: FiscalXmlTree, node: FiscalXmlNode, name: string): string | undefined {
  const value = tree.descendant(node, name)?.text.trim();
  return value !== undefined && value.length >= 1 && value.length <= 64 ? value : undefined;
}

/**
 * `nProt` do evento no XML devolvido pela Focus (procEvento* → retEvento* → infEvento: `retEvento` da NF-e,
 * `retEventoCTe`, `retEventoMDFe`...). Só aceita o evento do tipo pedido com cStat 135/136/155 e protocolo com os
 * dígitos do modelo (15; DC-e, NFCom e NFGás: 16).
 */
export function eventProtocolFromXml(
  xml: string, eventType: string, digits: 15 | 16 = 15, expected: EventProofExpectation = {},
): { protocol: string; registeredAt?: string } | null {
  const proof = eventProofFromXml(xml, eventType, digits, expected);
  if (!proof) return null;
  return proof.dhRegEvento ? { protocol: proof.nProt, registeredAt: proof.dhRegEvento } : { protocol: proof.nProt };
}

/**
 * FIX-CODEX-O6 (C5): a nota a que o evento tem de pertencer. `accessKey` = a chave da nota (o evento traz a dele no
 * `retEvento*`); `environment` = o ambiente da nota (o `tpAmb` do retorno do evento é obrigatório e tem de bater).
 */
export interface EventProofExpectation {
  accessKey?: string;
  environment?: FiscalEnvironment;
}

/** Tag da chave da nota no retorno do evento de cada modelo (chNFe, chCTe, chMDFe, chDCe, chNFCom, chNFGas). */
const EVENT_KEY_TAGS: readonly string[] = ['chNFe', 'chCTe', 'chMDFe', 'chDCe', 'chNFCom', 'chNFGas'];

function eventKeyIn(tree: FiscalXmlTree, node: FiscalXmlNode | undefined): string | undefined {
  if (!node) return undefined;
  for (const tag of EVENT_KEY_TAGS) {
    const value = xmlTag(tree, node, tag);
    if (value !== undefined) return value;
  }
  return undefined;
}

function tpAmbMatches(tpAmb: string | undefined, environment: FiscalEnvironment): boolean {
  if (tpAmb === '1') return environment === 'producao';
  if (tpAmb === '2') return environment === 'homologacao' || environment === 'simulacao';
  return false;
}

/**
 * Bloco `prova_evento` (tags oficiais) do XML do evento; mesmas conferências de `eventProtocolFromXml`. FIX-CODEX-O6 (C5):
 * também a chave (`chave`) e o ambiente (`tpAmb`) do retorno do evento, conferidos com a nota quando `expected` os traz — evento
 * de OUTRA nota ou de OUTRO ambiente nunca prova nada.
 */
export function eventProofFromXml(
  xml: string, eventType: string, digits: 15 | 16 = 15, expected: EventProofExpectation = {},
): { tpEvento: string; nProt: string; cStat: string; dhRegEvento?: string; chave?: string; tpAmb?: string } | null {
  // FIX-O9 (item 1): o XML vem da Focus (de fora): parser seguro do projeto, nunca expressão regular sobre o texto.
  const tree = tryParseFiscalXmlTree(xml);
  const retEvento = tree?.nodes.find((node) => /^retEvento/u.test(node.name));
  if (!tree || !retEvento) return null;
  if (xmlTag(tree, retEvento, 'tpEvento') !== eventType) return null;
  const cStat = xmlTag(tree, retEvento, 'cStat');
  if (!cStat || !EVENT_REGISTERED_SEFAZ.has(cStat)) return null;
  const nProt = xmlTag(tree, retEvento, 'nProt');
  if (!nProt || !new RegExp(`^\\d{${digits}}$`, 'u').test(nProt)) return null;
  // FIX-O9 (item 5): a chave do retorno; sem ela (no MOC é opcional no `retEvento*`), a do pedido do evento no MESMO XML
  // (`evento*/infEvento`, obrigatória e assinada pelo emitente). As duas presentes e diferentes → o XML não prova nada.
  const returnKey = eventKeyIn(tree, retEvento);
  const request = tree.nodes.find((node) => /^evento/u.test(node.name) && node.path.every((part) => !/^retEvento/u.test(part)));
  const requestKey = eventKeyIn(tree, tree.child(request, 'infEvento'));
  if (returnKey !== undefined && requestKey !== undefined && returnKey !== requestKey) return null;
  const chave = returnKey ?? requestKey;
  const tpAmb = xmlTag(tree, retEvento, 'tpAmb');
  if (expected.accessKey !== undefined && chave !== expected.accessKey) return null;
  if (expected.environment !== undefined && !tpAmbMatches(tpAmb, expected.environment)) return null;
  const dhRegEvento = xmlTag(tree, retEvento, 'dhRegEvento');
  return {
    tpEvento: eventType, nProt, cStat, ...(dhRegEvento ? { dhRegEvento } : {}), ...(chave ? { chave } : {}), ...(tpAmb ? { tpAmb } : {}),
  };
}

/**
 * Bloco `prova` (tags oficiais) a partir do `infProt` do XML autorizado do modelo; `null` sem o grupo.
 * FIX-O10 (4): o `infProt` só vale no lugar do leiaute — raiz de processo do modelo → grupo `prot*` do modelo → `infProt`
 * (filhos diretos). `infProt` solto, dentro do documento (conteúdo do emitente), sob o protocolo de outro modelo ou em outra
 * raiz não prova nada: o resultado é o mesmo de "sem XML" (sem prova; a nota fica incerta e a reconsulta conclui).
 */
export function authorizationProofFromXml(xml: string, type: DocumentKind): Record<string, string> | null {
  const keyTag = PROT_KEY_TAG[type];
  const group = PROT_GROUP[type];
  // FIX-O9 (item 1): parser seguro do projeto (XML de fora); comentário com um `infProt` falso não vale.
  const tree = keyTag && group ? tryParseFiscalXmlTree(xml) : null;
  if (!tree || !keyTag || !group || tree.root.name !== group.root) return null;
  const infProt = tree.child(tree.child(tree.root, group.prot), 'infProt');
  if (!infProt) return null;
  const prova: Record<string, string> = {};
  for (const [tag, name] of [[keyTag, 'chave'], ['nProt', 'nProt'], ['cStat', 'cStat'], ['tpAmb', 'tpAmb'], ['dhRecbto', 'dhRecbto']] as const) {
    const value = xmlTag(tree, infProt, tag);
    if (value !== undefined) prova[name] = value;
  }
  return prova;
}

function convertError(error: unknown): ProviderError {
  if (isProviderError(error)) return error;
  if (error instanceof FiscalFocusError) {
    const byCode: Partial<Record<string, FiscalProviderErrorCode>> = {
      FISCAL_PROVIDER_TIMEOUT: 'FISCAL_PROVIDER_TIMEOUT',
      FISCAL_PROVIDER_CONNECTION_LOST: 'FISCAL_PROVIDER_CONNECTION_LOST',
      FISCAL_PROVIDER_UNREACHABLE: 'FISCAL_PROVIDER_UNREACHABLE',
      FISCAL_PROVIDER_RESPONSE_TOO_LARGE: 'FISCAL_PROVIDER_RESPONSE_TOO_LARGE',
      FISCAL_PROVIDER_CREDENTIAL_REJECTED: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED',
      FISCAL_PROVIDER_BASE_URL_INVALID: 'FISCAL_PROVIDER_NOT_CONNECTED',
      FISCAL_PROVIDER_PATH_INVALID: 'FISCAL_PROVIDER_REJECTED',
      FISCAL_DOCUMENT_NOT_FOUND: 'FISCAL_PROVIDER_REJECTED',
      FISCAL_PROVIDER_REJECTED: 'FISCAL_PROVIDER_REJECTED',
    };
    const code = byCode[error.code];
    if (code) return new ProviderError(code, { cause: error });
  }
  // Erro desconhecido depois de começar a chamada: na dúvida, "pode ter chegado" (reconsultar antes de reenviar).
  return new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { cause: error });
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function invalid(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_REJECTED', { message });
}

function unavailable(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', { message });
}

function assertReference(reference: string): void {
  if (typeof reference !== 'string' || !REFERENCE_PATTERN.test(reference)) {
    throw invalid('Referência da nota inválida para a Focus NFe (1 a 100 caracteres: letras, números, "_" ou "-"). Nada foi enviado.');
  }
}

function assertLength(value: string, min: number, max: number, what: string): void {
  const length = typeof value === 'string' ? value.trim().length : 0;
  if (length < min || length > max) throw invalid(`${what} precisa ter de ${min} a ${max} caracteres. Nada foi enviado.`);
}

function assertKind(type: DocumentKind): void {
  if (!Object.hasOwn(FOCUS_EMIT_PATH, type)) {
    throw unavailable('A Focus NFe não emite este modelo de documento; ele só sai pelo emissor fiscal (open_notas_br). Nada foi enviado.');
  }
}

const label = (type: DocumentKind): string => FISCAL_MODEL_INFO[type]?.label ?? type;

const model = (events: ProviderEventKind[], options: Partial<ModelCapabilities> = {}): ModelCapabilities => ({
  events, voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true, ...options,
});

/**
 * O que a Focus faz em cada modelo, pela documentação oficial (tabela em `evidencias/F04/FOCUS-PONTE/README.md`). Evento
 * sem referência oficial fica fora, com o motivo.
 */
const FOCUS_BY_MODEL: Readonly<Record<DocumentKind, ModelCapabilities>> = Object.freeze({
  // Inutilização: até o cronograma da NT 2023.002 v1.02 (por UF; a data não é fixada aqui → null).
  nfe: model(['cancelamento', 'carta_correcao', 'manifestacao'], {
    voidNumbers: { available: true, until: null }, received: true,
    unavailableEvents: {
      epec: 'A Focus NFe não documenta o EPEC da NF-e na API (a contingência SVC é automática dela).',
      rtc: 'Os eventos da reforma tributária da NF-e não estão na documentação da API da Focus NFe.',
    },
    // Devolução (finNFe 4) e complementar (2): a tabela oficial de campos da Focus (D2, `campos-nfe-NotaFiscalXML.html`) documenta
    // `finalidade_emissao` e `notas_referenciadas[].chave_nfe` (tag refNFe, NotaReferenciadaXML). NFC-e não tem complementar e a
    // devolução de NFC-e sai em NF-e.
    finalities: ['devolucao', 'complementar'],
  }),
  // PDF: o DANFE da NFC-e vem em HTML.
  nfce: model(['cancelamento'], { voidNumbers: { available: true, until: null }, contingency: ['offline'], pdf: false }),
  // PDF: o DANFSe fica num endereço externo fora da lista de hosts.
  nfse: model(['cancelamento'], { pdf: false }),
  nfse_nacional: model(['cancelamento'], { pdf: false }),
  cte: model(['cancelamento', 'carta_correcao'], {
    unavailableEvents: {
      epec: 'A Focus NFe não documenta o EPEC do CT-e.',
      comprovante_entrega: 'A Focus NFe documenta só o evento de insucesso na entrega do CT-e, não o comprovante de entrega (110180).',
      cancelamento_comprovante_entrega: 'A Focus NFe não documenta o cancelamento do comprovante de entrega (110181).',
      desacordo: 'Na Focus NFe o desacordo é operação de CT-e RECEBIDO (ctes_recebidas), fora desta nota.',
      cancelamento_desacordo: 'A Focus NFe não documenta o cancelamento do desacordo.',
    },
  }),
  cteos: model(['cancelamento', 'carta_correcao'], {
    unavailableEvents: {
      informacoes_gtv: 'A Focus NFe não documenta o evento de informações da GTV do CT-e OS.',
      desacordo: 'Na Focus NFe o desacordo é operação de CT-e RECEBIDO (ctes_recebidas), fora desta nota.',
      cancelamento_desacordo: 'A Focus NFe não documenta o cancelamento do desacordo.',
    },
  }),
  cte_simplificado: model(['cancelamento', 'carta_correcao'], {
    unavailableEvents: {
      epec: 'A Focus NFe não documenta o EPEC do CT-e.',
      comprovante_entrega: 'A Focus NFe documenta só o evento de insucesso na entrega do CT-e, não o comprovante de entrega (110180).',
      cancelamento_comprovante_entrega: 'A Focus NFe não documenta o cancelamento do comprovante de entrega (110181).',
    },
  }),
  mdfe: model(['cancelamento', 'encerramento', 'inclusao_condutor', 'inclusao_dfe'], {
    unavailableEvents: { pagamento_operacao: 'A Focus NFe não documenta o evento de pagamento da operação do MDF-e (110116).' },
  }),
  dce: model(['cancelamento']),
  nfcom: model(['cancelamento']),
  nfgas: model(['cancelamento']),
});

export class FocusProviderAdapter implements FiscalProviderClientV2 {
  readonly id = 'focus_nfe' as const;
  private readonly client: FocusNfeClient;
  private readonly simulatorUrl: string | null;
  private readonly webhook: FocusWebhookConfig | null;
  private readonly now: () => number;
  private readonly cityNames: FocusCityNames;

  constructor(options: FocusProviderAdapterOptions = {}) {
    const simulatorUrl = options.simulatorUrl ?? null;
    if (simulatorUrl !== null && !isFocusSimulatorUrl(simulatorUrl)) {
      throw new Error('FISCAL_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador da Focus NFe roda em http://127.0.0.1, localhost ou ::1.');
    }
    this.client = options.client ?? new FocusNfeClient({
      ...(options.fetch ? { fetch: options.fetch } : {}),
      timeoutMs: options.timeoutMs ?? FOCUS_TIMEOUT_MS,
      simulator: simulatorUrl !== null,
      ...(options.nodeEnv !== undefined ? { nodeEnv: options.nodeEnv } : {}),
    });
    if (simulatorUrl !== null && !this.client.simulatorMode) {
      throw new Error('FISCAL_SIMULATOR_CLIENT_MISMATCH: o cliente da Focus precisa estar no modo simulador para usar o simulador.');
    }
    this.simulatorUrl = simulatorUrl === null ? null : new URL(simulatorUrl).origin;
    this.webhook = options.webhook ?? null;
    this.now = options.now ?? Date.now;
    this.cityNames = options.cityNames ?? NO_CITY_NAMES;
  }

  capabilities(): ProviderCapabilities {
    const byModel: Partial<Record<DocumentKind, ModelCapabilities>> = {};
    for (const [type, item] of Object.entries(FOCUS_BY_MODEL) as Array<[DocumentKind, ModelCapabilities]>) {
      byModel[type] = {
        ...item, events: [...item.events], voidNumbers: { ...item.voidNumbers }, contingency: [...item.contingency],
        ...(item.unavailableEvents ? { unavailableEvents: { ...item.unavailableEvents } } : {}),
        ...(item.unavailableFinalities ? { unavailableFinalities: { ...item.unavailableFinalities } } : {}),
        ...(item.finalities ? { finalities: [...item.finalities] } : {}),
      };
    }
    return {
      documentTypes: Object.keys(FOCUS_BY_MODEL) as DocumentKind[],
      cancel: true,
      correctionLetter: true,
      voidNumbers: true,
      manifest: true,
      receivedDistribution: true,
      contingency: 'automatica_do_provedor',
      webhook: this.webhook !== null,
      byModel,
    };
  }

  async issue(ctx: ProviderContext, req: { type: DocumentKind; reference: string; document: ProviderDocument; beforeSend?: () => void }): Promise<ProviderOutcome> {
    assertReference(req.reference);
    assertKind(req.type);
    const call = this.callContext(ctx);
    const body = await this.payloadFor(ctx, req.type, req.document);
    // Montar o corpo lê o banco e pode demorar.
    req.beforeSend?.();
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/${FOCUS_EMIT_PATH[req.type]}`,
      query: { ref: req.reference, ...(req.type === 'nfce' ? { completa: '1' } : {}) },
      body,
    });
    const codigo = text(response.payload.codigo);
    // A Focus deduplica pela referência: "já processada"/"em processamento" → a verdade está na consulta.
    if ((response.httpStatus === 422 || response.httpStatus === 409) && codigo !== undefined && ALREADY_EXISTS_CODES.has(codigo)) {
      return this.consultAfterPost(ctx, req, null);
    }
    const outcome = this.outcome(call, req.type, response, req.reference);
    // Emissão síncrona "autorizado" sem a prova (protocolo ou bloco `prova`): reconsulta, que busca a prova oficial.
    if (typeof response.payload.status === 'string' && AUTHORIZED_STATUSES.has(response.payload.status) && outcome.status !== 'autorizada') {
      return this.consultAfterPost(ctx, req, outcome);
    }
    return outcome;
  }

  /**
   * FIX-CODEX-O6 (C2): o POST disse que a referência foi processada ("autorizado" sem a prova completa, ou "já processada"), e a
   * consulta seguinte busca a prova oficial. Se a consulta CONTRADIZ o POST (404 "não encontrada", erro do pedido ou, depois
   * de "autorizado", recusa ou denegação), a evidência do POST é mantida e a nota fica
   * `situacao_incerta`: a reconsulta da MESMA referência resolve. Nunca vira `erro_envio` (que liberaria outro envio).
   */
  private async consultAfterPost(
    ctx: ProviderContext, req: { type: DocumentKind; reference: string }, posted: ProviderOutcome | null,
  ): Promise<ProviderOutcome> {
    let consulted: ProviderOutcome;
    try {
      consulted = await this.consult(ctx, { type: req.type, reference: req.reference });
    } catch (error) {
      if (posted === null) throw error;
      return { ...posted, status: 'situacao_incerta', raw: { ...posted.raw, consulta_contraditoria: { erro: convertError(error).code } } };
    }
    // "Não existe"/pedido recusado contradiz qualquer POST que disse ter processado; recusa/denegação contradiz o "autorizado".
    // Pendências (processando, contingência, incerta) não contradizem: a reconsulta segue.
    const contradicts = consulted.status === 'erro_envio'
      || (posted !== null && (consulted.status === 'rejeitada' || consulted.status === 'denegada'));
    if (!contradicts) return consulted;
    const base = posted ?? consulted;
    const { rejection: _rejection, ...kept } = base;
    return {
      ...kept,
      status: 'situacao_incerta',
      providerStatus: posted ? posted.providerStatus : 'referencia_ja_processada',
      httpStatus: posted ? posted.httpStatus : consulted.httpStatus,
      raw: { ...(posted ? posted.raw : {}), consulta_contraditoria: { status: consulted.providerStatus, http: consulted.httpStatus } },
    };
  }

  async consult(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<ProviderOutcome> {
    assertReference(req.reference);
    assertKind(req.type);
    const call = this.callContext(ctx);
    const response = await this.consultRaw(call, req.type, req.reference);
    if (response.httpStatus === 404 && NOT_FOUND_CODES.has(text(response.payload.codigo) ?? '')) {
      // A Focus não tem a referência: o pedido não chegou. Reenviar com a MESMA referência é seguro (a Focus
      // deduplica por `ref`); por isso é `erro_envio`, não incerteza. `nao_localizada` é o marcador comum com o
      // open_notas_br que deixa a D4 tirar a nota de `situacao_incerta` (A-02).
      return {
        ...this.outcome(call, req.type, response, req.reference),
        status: 'erro_envio',
        providerStatus: 'nao_localizada',
        rejection: rejection('nao_encontrado', 'A Focus NFe não encontrou nota com esta referência: o envio não chegou.'),
      };
    }
    return this.outcome(call, req.type, await this.withProof(call, req.type, response), req.reference);
  }

  async cancel(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; justification: string },
  ): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }> {
    assertReference(req.reference);
    assertKind(req.type);
    assertLength(req.justification, 15, 255, 'A justificativa do cancelamento');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'DELETE',
      path: `/v2/${RESOURCE_PATH[req.type]}/${encodeURIComponent(req.reference)}`,
      body: { justificativa: req.justification.trim() },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const ok = response.httpStatus >= 200 && response.httpStatus < 300;
    if (ok && typeof payload.status === 'string' && CANCELLED_STATUSES.has(payload.status)) {
      if (isFocusProofBlockKind(req.type)) {
        // A resposta do cancelamento não traz o protocolo do evento: a consulta lê o XML do evento guardado pela Focus.
        const consulted = await this.consult(ctx, { type: req.type, reference: req.reference });
        const evento = record(consulted.raw.prova_evento);
        const protocol = text(evento?.nProt);
        const registeredAt = text(evento?.dhRegEvento);
        if (consulted.status === 'cancelada' && protocol) {
          return { status: 'registrado', protocol, ...(registeredAt ? { registeredAt } : {}), raw: consulted.raw, documentStatus: 'cancelada' };
        }
        return { status: consulted.status === 'situacao_incerta' ? 'situacao_incerta' : 'processando', raw, documentStatus: consulted.status };
      }
      const enriched = await this.withCancellationProtocol(call, req.type, response, req.reference);
      const documentStatus = mapProviderStatus('focus_nfe', req.type, enriched.payload, enriched.httpStatus, ctx.environment).status;
      const protocol = text(enriched.payload.numero_protocolo);
      const registeredAt = text(enriched.payload.data_evento_cancelamento);
      if (documentStatus === 'cancelada' && protocol) {
        return { status: 'registrado', protocol, ...(registeredAt ? { registeredAt } : {}), raw, documentStatus };
      }
      return { status: documentStatus === 'situacao_incerta' ? 'situacao_incerta' : 'processando', raw, documentStatus };
    }
    if (ok && payload.status === 'erro_cancelamento') {
      return { status: 'rejeitado', rejection: errorMessage(payload), raw, documentStatus: await this.documentStatus(ctx, req) };
    }
    const codigo = text(payload.codigo);
    if (response.httpStatus === 422 && codigo === 'already_processed') {
      // "Já cancelada": a prova vem da consulta (cancelada só com o protocolo do evento, R-F4-04).
      const consulted = await this.consult(ctx, { type: req.type, reference: req.reference });
      return consulted.status === 'cancelada'
        ? { status: 'registrado', raw, documentStatus: 'cancelada', ...this.cancelProtocolOf(consulted) }
        : { status: 'situacao_incerta', raw, documentStatus: consulted.status };
    }
    if ([400, 403, 415, 422].includes(response.httpStatus) && codigo !== undefined) {
      return { status: 'rejeitado', rejection: rejection(codigo, text(payload.mensagem) ?? 'Cancelamento recusado.'), raw, documentStatus: await this.documentStatus(ctx, req) };
    }
    this.throwIfCredentialRejected(response);
    return { status: 'situacao_incerta', raw, documentStatus: await this.documentStatus(ctx, req) };
  }

  async correctionLetter(ctx: ProviderContext, req: { reference: string; text: string }): Promise<ProviderEventOutcome> {
    assertReference(req.reference);
    assertLength(req.text, 15, 1000, 'O texto da carta de correção');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/nfe/${encodeURIComponent(req.reference)}/carta_correcao`,
      body: { correcao: req.text.trim() },
    });
    return this.eventOutcome(call, 'nfe', req.reference, response, EVENT_TYPE.carta_correcao, 'caminho_xml_carta_correcao');
  }

  /**
   * F4-FOCUS-PONTE: eventos dos modelos de transporte pela Focus — CC-e do CT-e (uma correção por carta, com a tag do
   * leiaute: `campo_api: "0"`) e encerramento, inclusão de condutor e inclusão de DF-e do MDF-e. O corpo é o `dados` que
   * os serviços do DZ23 já montam (tags do leiaute), traduzido aqui.
   */
  async registerEvent(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; kind: ProviderEventKind; idempotencyKey: string; data: Readonly<Record<string, unknown>> },
  ): Promise<ProviderEventOutcome> {
    assertReference(req.reference);
    assertKind(req.type);
    const capability = FOCUS_BY_MODEL[req.type];
    if (!capability.events.includes(req.kind) || req.kind === 'cancelamento' || req.kind === 'manifestacao' || (req.type === 'nfe' && req.kind === 'carta_correcao')) {
      const reason = capability.unavailableEvents?.[req.kind];
      throw unavailable(`${reason ?? `A Focus NFe não faz o evento "${req.kind}" na ${label(req.type)} por esta operação.`} Nada foi enviado.`);
    }
    const call = this.callContext(ctx);
    const path = `/v2/${RESOURCE_PATH[req.type]}/${encodeURIComponent(req.reference)}`;
    if (req.kind === 'carta_correcao') {
      const response = await this.exchange(call, { method: 'POST', path: `${path}/carta_correcao`, body: cteCorrectionBody(req.data) });
      return this.eventOutcome(call, req.type, req.reference, response, EVENT_TYPE.carta_correcao, 'caminho_xml');
    }
    const body = await this.mdfeEventBody(ctx, req.kind, req.data);
    const route = req.kind === 'encerramento' ? 'encerrar' : req.kind;
    const response = await this.exchange(call, { method: 'POST', path: `${path}/${route}`, body });
    if (req.kind === 'encerramento' && response.httpStatus === 422 && text(response.payload.codigo) === 'mdfe_ja_encerrado') {
      // "Já encerrado": a prova do encerramento vem da consulta (XML do evento guardado pela Focus).
      const consulted = await this.consult(ctx, { type: 'mdfe', reference: req.reference });
      const evento = record(consulted.raw.prova_evento);
      const protocol = text(evento?.nProt);
      const registeredAt = text(evento?.dhRegEvento);
      return consulted.providerStatus === 'encerrado' && consulted.status === 'autorizada' && protocol
        ? { status: 'registrado', protocol, ...(registeredAt ? { registeredAt } : {}), raw: consulted.raw }
        : { status: 'situacao_incerta', raw: rawOf(response.payload) };
    }
    const eventType = EVENT_TYPE[req.kind as 'encerramento' | 'inclusao_condutor' | 'inclusao_dfe'];
    return this.eventOutcome(call, req.type, req.reference, response, eventType, 'caminho_xml');
  }

  async voidNumbers(
    ctx: ProviderContext,
    req: { model: '55' | '65'; series: string; from: number; to: number; justification: string },
  ): Promise<ProviderEventOutcome> {
    if (!/^\d{1,3}$/u.test(req.series)) throw invalid('Série inválida (1 a 3 dígitos). Nada foi enviado.');
    if (!Number.isSafeInteger(req.from) || !Number.isSafeInteger(req.to) || req.from < 1 || req.to < req.from || req.to > 999_999_999) {
      throw invalid('Faixa de numeração inválida (início ≥ 1 e fim ≥ início, até 999.999.999). Nada foi enviado.');
    }
    assertLength(req.justification, 15, 255, 'A justificativa da inutilização');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/${req.model === '55' ? 'nfe' : 'nfce'}/inutilizacao`,
      body: {
        cnpj: ctx.emitterCnpj,
        serie: req.series,
        numero_inicial: req.from,
        numero_final: req.to,
        justificativa: req.justification.trim(),
      },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const sefaz = text(payload.status_sefaz);
    if (response.httpStatus >= 200 && response.httpStatus < 300 && payload.status === 'autorizado') {
      const protocol = text(payload.protocolo_sefaz);
      return protocol && PROTOCOL_PATTERN.test(protocol) && (sefaz === undefined || VOID_REGISTERED_SEFAZ.has(sefaz))
        ? { status: 'registrado', protocol, raw }
        : { status: 'situacao_incerta', raw };
    }
    if (response.httpStatus >= 200 && response.httpStatus < 300 && payload.status === 'erro_autorizacao') {
      // FIX-DS-B (B-02): "mesma faixa" (563) e "número da faixa já inutilizado" (256) dizem que a inutilização PODE já existir
      // (reenvio do mesmo pedido): nunca recusa simples; a consulta das inutilizações decide.
      if (sefaz !== undefined && VOID_ALREADY_SEFAZ.has(sefaz)) return { status: 'situacao_incerta', raw };
      return { status: 'rejeitado', rejection: errorMessage(payload), raw };
    }
    return this.requestRejection(response, raw);
  }

  /**
   * FIX-DS-B (B-02): consulta das inutilizações (`GET /v2/{nfe|nfce}/inutilizacoes`, `reference_consultar_inutilizacoes.md`):
   * a faixa EXATA (modelo, série, início e fim) autorizada com protocolo de 15 dígitos (cStat 102) → `registrado`; senão `null`
   * (a autoridade não tem esta inutilização). Fora da porta v2: quem chama confere se o método existe.
   */
  async consultVoidNumbers(ctx: ProviderContext, req: { model: '55' | '65'; series: string; from: number; to: number }): Promise<ProviderEventOutcome | null> {
    const found = await this.findVoid(this.callContext(ctx), req);
    if (!found) return null;
    return { status: 'registrado', protocol: found.protocol, raw: rawOf(found.payload) };
  }

  /** FIX-DS-B (item 3): XML da inutilização homologada, pelo `caminho_xml` da consulta das inutilizações. */
  async downloadVoidXml(ctx: ProviderContext, req: { model: '55' | '65'; series: string; from: number; to: number }): Promise<Uint8Array> {
    const call = this.callContext(ctx);
    const found = await this.findVoid(call, req);
    const path = found ? text(found.payload.caminho_xml) : undefined;
    if (!path) throw invalid('A Focus NFe ainda não tem o XML desta inutilização. Consulte de novo em instantes.');
    return this.downloadFile(call, path, 'application/xml');
  }

  private async findVoid(call: CallContext, req: { model: '55' | '65'; series: string; from: number; to: number }): Promise<{ protocol: string; payload: Record<string, unknown> } | null> {
    if (!/^\d{1,3}$/u.test(req.series) || !Number.isSafeInteger(req.from) || !Number.isSafeInteger(req.to) || req.from < 1 || req.to < req.from) {
      throw invalid('Faixa de numeração inválida para a consulta de inutilização.');
    }
    const response = await this.exchange(call, {
      method: 'GET',
      path: `/v2/${req.model === '55' ? 'nfe' : 'nfce'}/inutilizacoes`,
      query: { cnpj: call.ctx.emitterCnpj, numero_inicial: String(req.from), numero_final: String(req.to) },
    });
    this.throwIfCredentialRejected(response);
    if (response.httpStatus < 200 || response.httpStatus >= 300) {
      throw invalid(`A Focus NFe recusou a consulta de inutilização: ${errorMessage(response.payload).message}`);
    }
    // A resposta é uma lista; o cliente HTTP a entrega embrulhada em `resultado` (`sanitizeProviderPayload`).
    const list: unknown[] = Array.isArray(response.payload.resultado) ? response.payload.resultado : [];
    for (const item of list) {
      const payload = record(item);
      if (!payload) continue;
      const sameRange = text(payload.serie) === req.series && Number(text(payload.numero_inicial)) === req.from && Number(text(payload.numero_final)) === req.to
        && (text(payload.modelo) === undefined || text(payload.modelo) === req.model);
      const protocol = text(payload.protocolo_sefaz);
      const sefaz = text(payload.status_sefaz);
      if (sameRange && payload.status === 'autorizado' && protocol && PROTOCOL_PATTERN.test(protocol) && (sefaz === undefined || VOID_REGISTERED_SEFAZ.has(sefaz))) {
        return { protocol, payload };
      }
    }
    return null;
  }

  async downloadXml(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; event?: { kind: string; sequence: number } },
  ): Promise<Uint8Array> {
    assertReference(req.reference);
    assertKind(req.type);
    const call = this.callContext(ctx);
    const consulted = await this.consultRaw(call, req.type, req.reference);
    this.throwIfNotFound(consulted);
    const payload = consulted.payload;
    let path: string | undefined;
    if (isFocusProofBlockKind(req.type)) {
      if (!req.event) path = text(payload.caminho_xml);
      else if (req.event.kind === 'cancelamento') path = text(payload.caminho_xml_cancelamento);
      else if (req.event.kind === 'encerramento' && req.type === 'mdfe') path = text(payload.caminho_xml_encerramento);
      else {
        throw unavailable(`A Focus NFe só devolve o XML deste evento (${req.event.kind}) na resposta do próprio pedido, não na consulta da ${label(req.type)}.`);
      }
    } else if (!req.event) path = text(payload.caminho_xml_nota_fiscal);
    else if (req.event.kind === 'cancelamento') path = text(payload.caminho_xml_cancelamento);
    else if (req.event.kind === 'carta_correcao') {
      // A consulta aponta só a ÚLTIMA carta de correção (vale sempre a última, até 20).
      const latest = Number(text(payload.numero_carta_correcao));
      if (latest !== req.event.sequence) {
        throw unavailable('A Focus NFe só entrega o XML da última carta de correção; as anteriores ficam no arquivo do DZ23.');
      }
      path = text(payload.caminho_xml_carta_correcao);
    } else {
      throw unavailable('Evento sem XML disponível na Focus NFe.');
    }
    if (!path) throw invalid('O XML ainda não está disponível na Focus NFe. Consulte a nota de novo em instantes.');
    return this.downloadFile(call, path, 'application/xml');
  }

  async downloadPdf(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Uint8Array> {
    assertReference(req.reference);
    assertKind(req.type);
    if (req.type === 'nfse' || req.type === 'nfse_nacional') {
      throw unavailable('O PDF da NFS-e (DANFSE) fica num endereço externo da Focus ainda não liberado no DZ23 (aguardando documentação). Baixe o XML.');
    }
    const call = this.callContext(ctx);
    const consulted = await this.consultRaw(call, req.type, req.reference);
    this.throwIfNotFound(consulted);
    const field = PDF_FIELD[req.type] ?? 'caminho_danfe';
    const path = text(consulted.payload[field]);
    if (!path) throw invalid(`A representação em PDF da ${label(req.type)} ainda não está disponível na Focus NFe. Consulte de novo em instantes.`);
    // NFC-e: a documentação devolve o DANFE em HTML (`/notas_fiscais_consumidor/...html`), não em PDF.
    if (!/\.pdf$/iu.test(new URL(path, 'https://focus.invalid').pathname)) {
      throw unavailable('A Focus NFe entrega a representação desta nota em HTML, não em PDF (aguardando documentação). Baixe o XML.');
    }
    const bytes = await this.downloadFile(call, path, 'application/pdf');
    if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') {
      throw invalid('A Focus NFe devolveu um arquivo que não é PDF.');
    }
    return bytes;
  }

  async listReceived(ctx: ProviderContext, req: { cnpj: string; cursor: string | null }): Promise<{ items: ReceivedSummary[]; nextCursor: string | null }> {
    if (req.cnpj !== ctx.emitterCnpj) {
      // Nunca lista DF-e de outro CNPJ (nem de outra empresa do mesmo grupo) com a conexão desta empresa.
      throw invalid('O CNPJ das notas recebidas precisa ser o da empresa conectada. Nada foi consultado.');
    }
    if (req.cursor !== null && !/^\d{1,20}$/u.test(req.cursor)) throw invalid('Cursor das notas recebidas inválido.');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'GET',
      path: '/v2/nfes_recebidas',
      query: { cnpj: req.cnpj, ...(req.cursor !== null ? { versao: req.cursor } : {}) },
    });
    this.throwIfCredentialRejected(response);
    if (response.httpStatus < 200 || response.httpStatus >= 300) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `A Focus NFe recusou a lista de notas recebidas: ${errorMessage(response.payload).message}` });
    }
    const list = Array.isArray(response.payload.resultado) ? response.payload.resultado : [];
    const items = list.map(record).filter((item): item is Record<string, unknown> => item !== undefined).map(receivedSummary)
      .filter((item): item is ReceivedSummary => item !== null);
    const highest = items.reduce<bigint | null>((max, item) => {
      const version = item.providerVersion === null ? null : BigInt(item.providerVersion);
      return version !== null && (max === null || version > max) ? version : max;
    }, null);
    const nextCursor = response.maxVersion ?? (highest === null ? null : String(highest));
    return { items, nextCursor };
  }

  async manifest(ctx: ProviderContext, req: { accessKey: string; kind: ManifestKind; justification?: string }): Promise<ProviderEventOutcome> {
    if (!isValidAccessKey(req.accessKey, '55')) throw invalid('Chave de acesso da NF-e inválida. Nada foi enviado.');
    if (!(MANIFEST_KINDS as readonly string[]).includes(req.kind)) throw invalid('Tipo de manifestação inválido. Nada foi enviado.');
    if (req.kind === 'nao_realizada') assertLength(req.justification ?? '', 15, 255, 'A justificativa da operação não realizada');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/nfes_recebidas/${req.accessKey}/manifesto`,
      body: { tipo: req.kind, ...(req.kind === 'nao_realizada' ? { justificativa: (req.justification ?? '').trim() } : {}) },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const sefaz = text(payload.status_sefaz);
    if (response.httpStatus >= 200 && response.httpStatus < 300) {
      if (payload.status === 'evento_registrado') {
        const protocol = text(payload.protocolo);
        const registeredAt = text(payload.data_manifesto);
        return protocol && PROTOCOL_PATTERN.test(protocol) && (sefaz === undefined || EVENT_REGISTERED_SEFAZ.has(sefaz))
          ? { status: 'registrado', protocol, ...(registeredAt ? { registeredAt } : {}), raw }
          : { status: 'situacao_incerta', raw };
      }
      if (payload.status === 'erro') {
        return sefaz !== undefined && EVENT_DUPLICITY_SEFAZ.has(sefaz)
          ? { status: 'situacao_incerta', raw }
          : { status: 'rejeitado', rejection: errorMessage(payload), raw };
      }
      return { status: 'situacao_incerta', raw };
    }
    return this.requestRejection(response, raw);
  }

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): ProviderWebhookNotice {
    return verifyFocusWebhook(this.webhook, rawBody, headers);
  }

  async healthCheck(ctx: ProviderContext): Promise<ProviderHealth> {
    const checkedAt = () => new Date(this.now()).toISOString();
    let call: CallContext;
    try {
      call = this.callContext(ctx);
    } catch {
      return { status: 'nao_configurado', checkedAt: checkedAt(), latencyMs: null, message: 'Focus NFe (ponte) pronta, aguardando a credencial da empresa.' };
    }
    const started = this.now();
    try {
      const response = await this.exchange(call, { method: 'GET', path: '/v2/hooks' });
      const latencyMs = Math.max(0, this.now() - started);
      if (response.httpStatus === 401 || response.httpStatus === 403) {
        return { status: 'falha', checkedAt: checkedAt(), latencyMs, message: 'A Focus NFe recusou a credencial da empresa.' };
      }
      if (response.httpStatus >= 200 && response.httpStatus < 300) {
        return {
          status: 'ok',
          checkedAt: checkedAt(),
          latencyMs,
          message: ctx.environment === 'simulacao' ? 'Simulador da Focus NFe respondendo (sem valor fiscal).' : 'Focus NFe respondendo.',
        };
      }
      return { status: 'degradado', checkedAt: checkedAt(), latencyMs, message: 'A Focus NFe respondeu com erro; tente de novo em instantes.' };
    } catch {
      return { status: 'falha', checkedAt: checkedAt(), latencyMs: Math.max(0, this.now() - started), message: 'Não foi possível falar com a Focus NFe agora.' };
    }
  }

  // ---------------------------------------------------------------------------------------------------

  /** Corpo da Focus: envelope do contrato traduzido (`focus/models`) ou o formato próprio da Focus (NF-e, NFC-e, NFS-e). */
  private async payloadFor(ctx: ProviderContext, type: DocumentKind, document: ProviderDocument): Promise<Record<string, unknown>> {
    try {
      // NF-e, NFC-e e NFS-e no documento interno do DZ23 (compositor da C5): tradutor `focus/translate` (o que falta recusa com
      // `FiscalTranslationError`, nada sai).
      if (isDz23FiscalDocument(document)) {
        const emitter = dz23EmitterCnpj(document);
        if (emitter !== null && emitter !== ctx.emitterCnpj.toUpperCase()) {
          throw invalid('O emitente do documento é outro CNPJ, diferente do estabelecimento desta nota. Nada foi enviado.');
        }
        const dhEmi = (document as { identificacao?: { dhEmi?: string } }).identificacao?.dhEmi ?? '';
        return await translateDz23ToFocus(document, type, this.translationContext(ctx, dhEmi));
      }
      if (isContractEnvelope(document)) {
        const translate = FOCUS_ENVELOPE_TRANSLATORS[type];
        if (!translate) {
          throw new FocusPayloadError('FOCUS_PAYLOAD_KIND_UNAVAILABLE',
            `A ${label(type)} pela Focus NFe vai no formato próprio da Focus; o envelope do contrato deste modelo não tem tradutor.`, 'documento');
        }
        const emitter = emitterOf(document);
        if (emitter !== null && emitter !== ctx.emitterCnpj.toUpperCase()) {
          throw invalid('O emitente do documento é outro CNPJ, diferente do estabelecimento desta nota. Nada foi enviado.');
        }
        const envelope = openFocusEnvelope(document, type);
        return await translate(envelope, this.translationContext(ctx, envelope.dhEmi));
      }
      if (!LEGACY_PAYLOAD_KINDS.has(type)) {
        throw new FocusPayloadError('FOCUS_PAYLOAD_KIND_UNAVAILABLE',
          `A ${label(type)} pela Focus NFe precisa chegar no envelope do contrato (calculo, dhEmi, emitente, documento).`, 'documento');
      }
      return toFocusPayload({ ...(document as unknown as FocusDocumentInput), kind: type } as FocusDocumentInput);
    } catch (error) {
      if (error instanceof FocusPayloadError) {
        throw new ProviderError(
          error.code === 'FOCUS_PAYLOAD_KIND_UNAVAILABLE' ? 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' : 'FISCAL_PROVIDER_REJECTED',
          { message: `${error.message} Nada foi enviado.`, cause: error },
        );
      }
      throw error;
    }
  }

  private translationContext(ctx: ProviderContext, dhEmi: string): FocusTranslationContext {
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const on = dhEmi.slice(0, 10);
    const rntrc = ctx.credential.registrations?.rntrc;
    return {
      cityName: (cityIbge) => this.cityNames.nameOf(scope, cityIbge, on),
      rntrc: typeof rntrc === 'string' && /^\d{8}$/u.test(rntrc) ? rntrc : null,
    };
  }

  /** Corpo dos eventos do MDF-e na Focus (`reference_encerrar_mdfe.md`, `_incluir_condutor_`, `_incluir_dfe_`). */
  private async mdfeEventBody(ctx: ProviderContext, kind: ProviderEventKind, data: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    if (kind === 'encerramento') {
      const closedOn = text(data.dtEnc);
      const uf = UF_BY_CODE[text(data.cUF) ?? ''];
      const city = text(data.cMun);
      if (!closedOn || !/^\d{4}-\d{2}-\d{2}$/u.test(closedOn) || !uf || !city || !/^\d{7}$/u.test(city)) {
        throw invalid('Encerramento do MDF-e sem data, UF ou município válidos. Nada foi enviado.');
      }
      const name = await this.cityNames.nameOf(scope, city, closedOn);
      if (!name) throw invalid(`Município ${city} fora da tabela oficial do IBGE carregada no DZ23: a Focus NFe exige o nome do município do encerramento. Nada foi enviado.`);
      return { data: closedOn, sigla_uf: uf, nome_municipio: name.trim().slice(0, 60) };
    }
    if (kind === 'inclusao_condutor') {
      const name = text(data.xNome);
      const cpf = text(data.CPF);
      if (!name || !cpf || !/^\d{11}$/u.test(cpf)) throw invalid('Inclusão de condutor sem nome ou CPF válidos. Nada foi enviado.');
      return { nome: name, cpf };
    }
    const protocol = text(data.nProt);
    const loading = text(data.cMunCarrega);
    const documents = Array.isArray(data.infDoc) ? data.infDoc.map(record) : [];
    if (!protocol || !loading || documents.length === 0 || documents.some((item) => !item)) {
      throw invalid('Inclusão de DF-e sem protocolo, município de carregamento ou documentos. Nada foi enviado.');
    }
    return {
      protocolo: protocol,
      codigo_municipio_carregamento: loading,
      ...(text(data.xMunCarrega) ? { nome_municipio_carregamento: text(data.xMunCarrega) } : {}),
      documentos: documents.map((item) => ({
        codigo_municipio_descarregamento: text(item!.cMunDescarga),
        ...(text(item!.xMunDescarga) ? { nome_municipio_descarregamento: text(item!.xMunDescarga) } : {}),
        chave_nfe: text(item!.chNFe),
      })),
    };
  }

  /**
   * Resultado de um evento na Focus: aceito (`autorizado`, `encerrado`, `incluido`) só vira "registrado" com o protocolo
   * do EVENTO lido do XML do evento; recusa da autoridade → `rejeitado` (duplicidade → incerto); pedido inválido →
   * `rejeitado` com o código da Focus; o resto → incerto.
   */
  private async eventOutcome(
    call: CallContext, type: DocumentKind, reference: string, response: FocusExchangeResponse, eventType: string, xmlField: string,
  ): Promise<ProviderEventOutcome> {
    const payload = response.payload;
    const raw = rawOf(payload);
    const sequence = Number(text(payload.numero_carta_correcao));
    const sequenceField = Number.isSafeInteger(sequence) && sequence >= 1 && sequence <= 20 ? { sequence } : {};
    const sefaz = text(payload.status_sefaz);
    const ok = response.httpStatus >= 200 && response.httpStatus < 300;
    if (ok && typeof payload.status === 'string' && ['autorizado', 'encerrado', 'incluido'].includes(payload.status)) {
      if (sefaz !== undefined && !EVENT_REGISTERED_SEFAZ.has(sefaz)) return { status: 'situacao_incerta', ...sequenceField, raw };
      const path = text(payload[xmlField]);
      const digits = FISCAL_MODEL_INFO[type].protocolDigits === 16 ? 16 : 15;
      let proof: ReturnType<typeof eventProtocolFromXml> = null;
      let xml: Uint8Array | undefined;
      if (path) {
        try {
          // FIX-CODEX-O6 (C5): o evento tem de ser desta nota (chave da consulta) e do ambiente dela. (C8): os bytes lidos aqui
          // são os únicos que a Focus entrega para estes eventos — vão para quem guarda no arquivo fiscal.
          const accessKey = await this.documentKey(call, type, reference);
          const bytes = await this.downloadFile(call, path, 'application/xml');
          proof = accessKey === undefined ? null
            : eventProtocolFromXml(Buffer.from(bytes).toString('utf8'), eventType, digits, { accessKey, environment: call.ctx.environment });
          if (proof) xml = bytes;
        } catch {
          proof = null;
        }
      }
      return proof
        ? { status: 'registrado', protocol: proof.protocol, ...(proof.registeredAt ? { registeredAt: proof.registeredAt } : {}), ...sequenceField, raw, ...(xml ? { xml } : {}) }
        : { status: 'situacao_incerta', ...sequenceField, raw };
    }
    if (ok && (payload.status === 'erro_autorizacao' || payload.status === 'erro')) {
      return sefaz !== undefined && EVENT_DUPLICITY_SEFAZ.has(sefaz)
        ? { status: 'situacao_incerta', raw }
        : { status: 'rejeitado', rejection: errorMessage(payload), raw };
    }
    return this.requestRejection(response, raw);
  }

  private callContext(ctx: ProviderContext): CallContext {
    const apiKey = ctx.credential?.apiKey;
    if (typeof apiKey !== 'string' || apiKey.length === 0) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
    let baseUrl: string;
    if (ctx.environment === 'simulacao') {
      if (this.simulatorUrl === null) {
        throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
          message: 'O ambiente de simulação está desligado (FISCAL_SIMULATOR=off). Conecte a Focus NFe em homologação ou produção.',
        });
      }
      baseUrl = this.simulatorUrl;
    } else if (ctx.environment === 'producao') {
      baseUrl = FOCUS_PRODUCTION_URL;
    } else if (ctx.environment === 'homologacao') {
      baseUrl = FOCUS_HOMOLOGATION_URL;
    } else {
      // FIX-O2: ambiente desconhecido nunca vira homologação calado (falha fechado, nada sai).
      throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
        message: 'O ambiente fiscal da empresa está inválido. Nada foi enviado; revise o ambiente em Configurações fiscais.',
      });
    }
    if (ctx.credential.baseUrl !== undefined && ctx.credential.baseUrl !== '') {
      if (originOf(ctx.credential.baseUrl) !== baseUrl) {
        throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
          message: 'A conexão da Focus NFe aponta para outro ambiente que o da nota. Nada foi enviado; revise a conexão em Configurações fiscais.',
        });
      }
    }
    return { ctx, credential: { apiKey, baseUrl } };
  }

  private async exchange(call: CallContext, request: FocusExchangeRequest): Promise<FocusExchangeResponse> {
    try {
      return withoutInternalProof(await this.client.exchange(call.credential, request));
    } catch (error) {
      throw convertError(error);
    }
  }

  private async downloadFile(call: CallContext, location: string, accept: 'application/xml' | 'application/pdf'): Promise<Uint8Array> {
    try {
      return await this.client.downloadFile(call.credential, location, accept);
    } catch (error) {
      throw convertError(error);
    }
  }

  private async downloadText(call: CallContext, location: string): Promise<string> {
    return Buffer.from(await this.downloadFile(call, location, 'application/xml')).toString('utf8');
  }

  private consultRaw(call: CallContext, type: DocumentKind, reference: string): Promise<FocusExchangeResponse> {
    return this.exchange(call, {
      method: 'GET',
      path: `/v2/${RESOURCE_PATH[type]}/${encodeURIComponent(reference)}`,
      ...(COMPLETE_CONSULT.has(type) ? { query: { completa: '1' } } : {}),
    });
  }

  /** Prova oficial do modelo no corpo da consulta (protocolo do cancelamento da NF-e/NFC-e; blocos dos outros modelos). */
  private async withProof(call: CallContext, type: DocumentKind, response: FocusExchangeResponse): Promise<FocusExchangeResponse> {
    if (isFocusProofBlockKind(type)) return this.withProofBlocks(call, type, response);
    return this.withCancellationProtocol(call, type, response);
  }

  /**
   * F4-FOCUS-PONTE: monta `prova` (autorização) e `prova_evento` (cancelamento; encerramento do MDF-e) com as tags
   * oficiais, das fontes oficiais que a própria Focus devolve. Sem fonte legível: sem bloco (situação incerta ou
   * cancelamento pendente; a reconsulta conclui). Nunca inventa campo.
   */
  private async withProofBlocks(call: CallContext, type: DocumentKind, response: FocusExchangeResponse): Promise<FocusExchangeResponse> {
    const payload = response.payload;
    const status = typeof payload.status === 'string' ? payload.status : '';
    const closed = type === 'mdfe' && status === 'encerrado';
    const cancelled = CANCELLED_STATUSES.has(status);
    if (response.httpStatus < 200 || response.httpStatus >= 300 || (!AUTHORIZED_STATUSES.has(status) && !closed && !cancelled)) return response;
    // FIX-CODEX-O6 (C6): o corpo já chega sem `prova`/`prova_evento` (`exchange`); só o que é montado aqui vale.
    const enriched: Record<string, unknown> = { ...payload };
    if (!cancelled) {
      const proof = await this.authorizationProof(call, type, payload);
      if (proof.prova) enriched.prova = proof.prova;
      if (proof.divergent) enriched.prova_divergente = true;
    }
    if (cancelled || closed) {
      const path = text(cancelled ? payload.caminho_xml_cancelamento : payload.caminho_xml_encerramento);
      const digits = FISCAL_MODEL_INFO[type].protocolDigits === 16 ? 16 : 15;
      // FIX-CODEX-O6 (C5): o evento tem de ser DESTA nota (a chave que a Focus devolve no corpo ou na prova da autorização) e
      // do ambiente da nota; sem a chave da nota, nada prova (cancelamento pendente; a reconsulta conclui).
      const accessKey = text(record(enriched.prova)?.chave) ?? bareKey(payload.chave);
      if (path && accessKey !== undefined) {
        try {
          const proof = eventProofFromXml(await this.downloadText(call, path), cancelled ? EVENT_TYPE.cancelamento : EVENT_TYPE.encerramento, digits,
            { accessKey, environment: call.ctx.environment });
          if (proof) enriched.prova_evento = proof;
        } catch {
          // Sem o XML do evento agora: sem prova (cancelamento pendente / incerto); a reconsulta conclui.
        }
      }
    }
    return { ...response, payload: enriched };
  }

  /**
   * FIX-CODEX-O6 (C10): prova da autorização do bloco `protocolo` da consulta completa (CT-e) e do `infProt` do XML autorizado.
   * Bloco incompleto (ou `{}`) não impede o XML; as duas fontes completas e divergentes (chave, protocolo, cStat ou tpAmb) →
   * nenhuma prova e a divergência registrada no corpo guardado (`prova_divergente`): a nota fica incerta.
   */
  private async authorizationProof(call: CallContext, type: DocumentKind, payload: Record<string, unknown>): Promise<{ prova: Record<string, string> | null; divergent: boolean }> {
    const block = this.protocolBlockProof(payload);
    const xml = await this.xmlProof(call, type, text(payload.caminho_xml));
    // FIX-O12: a prova tem de ser DESTA nota — a chave que a Focus devolve no corpo, quando vem, manda. Bloco ou XML com outra
    // chave (XML de outro documento do mesmo emitente, por exemplo) não prova nada: incerta, com a divergência registrada.
    const bodyKey = bareKey(payload.chave);
    if (bodyKey !== undefined && [block, xml].some((proof) => proof?.chave !== undefined && proof.chave !== bodyKey)) {
      return { prova: null, divergent: true };
    }
    if (isCompleteProof(block) && isCompleteProof(xml)) {
      const divergent = (['chave', 'nProt', 'cStat', 'tpAmb'] as const).some((name) => block[name] !== xml[name]);
      return divergent ? { prova: null, divergent: true } : { prova: block, divergent: false };
    }
    if (isCompleteProof(block)) return { prova: block, divergent: false };
    if (isCompleteProof(xml)) return { prova: xml, divergent: false };
    return { prova: xml ?? block, divergent: false };
  }

  /** `protocolo` da consulta completa do CT-e (`reference_consultar_cte_cte_os.md`): chave, protocolo, status, ambiente, data. */
  private protocolBlockProof(payload: Record<string, unknown>): Record<string, string> | null {
    const block = record(payload.protocolo);
    if (!block) return null;
    const prova: Record<string, string> = {};
    for (const [from, to] of [['chave', 'chave'], ['protocolo', 'nProt'], ['status', 'cStat'], ['ambiente', 'tpAmb'], ['data_recebimento', 'dhRecbto']] as const) {
      const value = text(block[from]);
      if (value !== undefined) prova[to] = value;
    }
    return prova;
  }

  private async xmlProof(call: CallContext, type: DocumentKind, path: string | undefined): Promise<Record<string, string> | null> {
    if (!path) return null;
    try {
      return authorizationProofFromXml(await this.downloadText(call, path), type);
    } catch {
      return null;
    }
  }

  /**
   * NF-e/NFC-e cancelada sem `numero_protocolo` no corpo: lê o protocolo do EVENTO no XML do cancelamento
   * que a própria Focus guarda. Sem XML legível, o corpo segue sem protocolo (`cancelamento_pendente`).
   */
  private async withCancellationProtocol(call: CallContext, type: DocumentKind, response: FocusExchangeResponse, reference?: string): Promise<FocusExchangeResponse> {
    const payload = response.payload;
    if (payload.status !== 'cancelado' || text(payload.numero_protocolo) !== undefined) return response;
    if (type !== 'nfe' && type !== 'nfce') return response;
    const path = text(payload.caminho_xml_cancelamento);
    if (!path) return response;
    let xml: string;
    try {
      xml = await this.downloadText(call, path);
    } catch {
      // FIX-O2: o cancelamento já foi aceito; sem o XML do evento não há protocolo → `cancelamento_pendente`
      // (a reconsulta conclui). Nunca vira erro de quem cancelou.
      return response;
    }
    // FIX-CODEX-O6 (C5): o evento tem de ser desta nota (chave_nfe do corpo; na resposta do pedido, a da consulta) e do
    // ambiente dela; sem a chave, sem prova.
    const accessKey = bareKey(payload.chave_nfe) ?? (reference !== undefined ? await this.documentKey(call, type, reference) : undefined);
    const proof = accessKey === undefined ? null : eventProtocolFromXml(xml, EVENT_TYPE.cancelamento, 15, { accessKey, environment: call.ctx.environment });
    if (!proof) return response;
    return {
      ...response,
      payload: {
        ...payload,
        numero_protocolo: proof.protocol,
        ...(proof.registeredAt ? { data_evento_cancelamento: proof.registeredAt } : {}),
      },
    };
  }

  /**
   * FIX-CODEX-O6 (C5/C8): chave de acesso da nota desta referência, pela consulta (para conferir que o XML de um evento é desta
   * nota). Consulta que falha, de outra referência ou de outro emitente → nenhuma chave (o evento fica sem prova).
   */
  private async documentKey(call: CallContext, type: DocumentKind, reference: string): Promise<string | undefined> {
    try {
      const response = await this.consultRaw(call, type, reference);
      if (response.httpStatus < 200 || response.httpStatus >= 300) return undefined;
      const accessKey = bareKey(response.payload.chave) ?? bareKey(response.payload.chave_nfe);
      return identityMismatches(response.payload, reference, call.ctx.emitterCnpj, accessKey).length === 0 ? accessKey : undefined;
    } catch {
      return undefined;
    }
  }

  private cancelProtocolOf(outcome: ProviderOutcome): { protocol?: string } {
    const protocol = text(outcome.raw.numero_protocolo) ?? text(record(outcome.raw.prova_evento)?.nProt);
    return protocol ? { protocol } : {};
  }

  private async documentStatus(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<CanonicalFiscalStatus> {
    try {
      return (await this.consult(ctx, req)).status;
    } catch {
      return 'situacao_incerta';
    }
  }

  private throwIfCredentialRejected(response: FocusExchangeResponse): void {
    if (response.httpStatus === 401) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  }

  private throwIfNotFound(response: FocusExchangeResponse): void {
    this.throwIfCredentialRejected(response);
    if (response.httpStatus === 404) throw invalid('A Focus NFe não encontrou nota com esta referência.');
    if (response.httpStatus < 200 || response.httpStatus >= 300) {
      throw invalid(`A Focus NFe recusou a consulta: ${errorMessage(response.payload).message}`);
    }
  }

  /** Pedido recusado na validação da Focus (400/403/404/409/415/422 com `codigo`) ou resposta sem sentido. */
  private requestRejection(response: FocusExchangeResponse, raw: Record<string, unknown>): ProviderEventOutcome {
    this.throwIfCredentialRejected(response);
    const codigo = text(response.payload.codigo);
    if ([400, 403, 404, 409, 415, 422].includes(response.httpStatus) && codigo !== undefined) {
      return { status: 'rejeitado', rejection: rejection(codigo, text(response.payload.mensagem) ?? 'Pedido recusado pela Focus NFe.'), raw };
    }
    return { status: 'situacao_incerta', raw };
  }

  private outcome(call: CallContext, type: DocumentKind, response: FocusExchangeResponse, reference: string): ProviderOutcome {
    const outcome = this.mappedOutcome(call, type, response);
    // FIX-CODEX-O6 (C4): resposta de outra referência ou de outro emitente → incerta, sem chave, protocolo nem prova (nada de
    // vincular XML, PDF ou evento a esta nota).
    const mismatches = identityMismatches(response.payload, reference, call.ctx.emitterCnpj, outcome.accessKey);
    if (mismatches.length === 0) return outcome;
    const { prova: _prova, prova_evento: _evento, ...raw } = outcome.raw;
    return {
      status: 'situacao_incerta', providerStatus: outcome.providerStatus, httpStatus: outcome.httpStatus, authority: outcome.authority,
      environment: outcome.environment, raw: { ...raw, divergencia_identidade: mismatches },
    };
  }

  private mappedOutcome(call: CallContext, type: DocumentKind, response: FocusExchangeResponse): ProviderOutcome {
    if (response.httpStatus === 401) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const environment: FiscalEnvironment = call.ctx.environment;
    const authority = authorityFor(type, environment);
    assertEnvironmentAuthority(environment, authority);
    const payload = response.payload;
    const mapped = mapProviderStatus('focus_nfe', type, payload, response.httpStatus, environment);
    const fields: Partial<ProviderOutcome> = {};
    let accessKey: string | undefined;
    let protocol: string | undefined;
    let authorizedAt: string | undefined;
    let processedAt: string | undefined;
    if (isFocusProofBlockKind(type)) {
      const prova = record(payload.prova);
      accessKey = text(prova?.chave) ?? text(payload.chave)?.replace(/^[A-Za-z]{2,6}(?=[0-9A-Z]{44}$)/u, '');
      protocol = text(prova?.nProt);
      authorizedAt = text(prova?.dhRecbto);
    } else {
      const protocolBlock = record(payload.protocolo_nota_fiscal);
      // FIX-O5: a NFS-e Nacional não tem `chave_nfe`; a chave de 50 vem da `url` e do nome do XML (mesma regra do mapa).
      const nfseNacional = type === 'nfse_nacional';
      accessKey = nfseNacional ? focusNfseNacionalAccessKey(payload) : text(payload.chave_nfe)?.replace(/^NFe/u, '');
      protocol = text(payload.protocolo) ?? text(protocolBlock?.numero_protocolo);
      authorizedAt = text(protocolBlock?.data_recebimento) ?? (type === 'nfse' || nfseNacional ? text(payload.data_emissao) : undefined);
      processedAt = nfseNacional ? focusNfseNacionalProcessedAt(payload) : undefined;
    }
    if (accessKey) fields.accessKey = accessKey;
    const number = text(payload.numero);
    if (number) fields.number = number;
    const series = text(payload.serie);
    if (series) fields.series = series;
    const verificationCode = text(payload.codigo_verificacao);
    if (verificationCode) fields.verificationCode = verificationCode;
    if (protocol) fields.protocol = protocol;
    if (mapped.status === 'autorizada' && authorizedAt) fields.authorizedAt = authorizedAt;
    if (mapped.status === 'autorizada' && processedAt) fields.processedAt = processedAt;
    return {
      status: mapped.status,
      providerStatus: typeof payload.status === 'string' ? payload.status.slice(0, 100) : `http_${response.httpStatus}`,
      httpStatus: response.httpStatus,
      authority,
      environment,
      ...fields,
      ...(mapped.rejection ? { rejection: mapped.rejection } : {}),
      raw: rawOf(payload),
    };
  }
}

/** CNPJ/CPF do emitente no envelope do contrato. */
function emitterOf(doc: ProviderDocument): string | null {
  const emitente = record((doc as Record<string, unknown>).emitente);
  const value = text(emitente?.CNPJ) ?? text(emitente?.CPF);
  return value ? value.toUpperCase() : null;
}

/**
 * CC-e do CT-e na Focus (`reference_carta_correcao_cte_cte_os.md`): UM campo por pedido, com a tag do leiaute
 * (`campo_api: "0"`). O `dados` do DZ23 (E2) traz `infCorrecao` com grupo, campo, valor e item; mais de uma correção
 * não tem forma documentada na Focus → recusa (nada é enviado pela metade).
 */
function cteCorrectionBody(data: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const changes = Array.isArray(data.infCorrecao) ? data.infCorrecao.map(record) : [];
  if (changes.length !== 1 || !changes[0]) {
    throw unavailable(`A Focus NFe recebe uma correção por carta de correção do CT-e (documentação oficial); esta carta tem ${changes.length}. Faça uma carta por correção. Nada foi enviado.`);
  }
  const change = changes[0];
  const group = text(change.grupoAlterado);
  const field = text(change.campoAlterado);
  const value = text(change.valorAlterado);
  if (!group || !field || !value) throw invalid('Correção do CT-e sem grupo, campo ou valor. Nada foi enviado.');
  const item = text(change.nroItemAlterado);
  return {
    grupo_corrigido: group,
    campo_corrigido: field,
    valor_corrigido: value,
    ...(item ? { numero_item_grupo_corrigido: item } : {}),
    campo_api: '0',
  };
}

function receivedSummary(item: Record<string, unknown>): ReceivedSummary | null {
  const accessKey = text(item.chave_nfe)?.replace(/^NFe/u, '');
  if (!accessKey || !isValidAccessKey(accessKey)) return null;
  const situacao = text(item.situacao);
  const status: ReceivedSummary['status'] = situacao === 'autorizada' || situacao === 'cancelada' || situacao === 'denegada' ? situacao : 'desconhecida';
  const manifestationText = text(item.manifestacao_destinatario);
  const manifestation = manifestationText !== undefined && (MANIFEST_KINDS as readonly string[]).includes(manifestationText)
    ? (manifestationText as ManifestKind)
    : null;
  let totalCents: number | null = null;
  const total = text(item.valor_total);
  if (total !== undefined) {
    try {
      totalCents = decimalStringToCents(total);
    } catch {
      totalCents = null;
    }
  }
  const version = text(item.versao);
  return {
    accessKey,
    // FIX-O2: sem `documento_emitente`, o CNPJ/CPF do emitente vem da própria chave (posições 7 a 20, já conferida).
    issuerCnpj: text(item.documento_emitente) ?? accessKey.slice(6, 20),
    issuerName: text(item.nome_emitente) ?? null,
    issuedAt: text(item.data_emissao) ?? null,
    totalCents,
    status,
    manifestation,
    providerVersion: version !== undefined && /^\d{1,20}$/u.test(version) ? version : null,
  };
}

/** Variáveis da junção de ambiente (ver `focus-simulator-env.ts`). */
export interface FocusAdapterEnv {
  NODE_ENV: string;
  FISCAL_SIMULATOR: 'off' | 'on';
  FOCUS_NFE_SIMULATOR_URL: string;
  FOCUS_NFE_WEBHOOK_AUTH?: string | undefined;
  FOCUS_NFE_WEBHOOK_HEADER?: string | undefined;
}

/** Fábrica para o registro de provedores (`fiscal/providers/registry.ts`, junção D2/D3). */
export function createFocusProviderAdapter(env: FocusAdapterEnv, options: Pick<FocusProviderAdapterOptions, 'fetch' | 'now' | 'cityNames'> = {}): FocusProviderAdapter {
  const simulatorOn = env.FISCAL_SIMULATOR === 'on';
  if (simulatorOn && env.NODE_ENV === 'production') {
    throw new Error('FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção a emissão de notas nunca usa o simulador.');
  }
  return new FocusProviderAdapter({
    ...options,
    nodeEnv: env.NODE_ENV,
    simulatorUrl: simulatorOn ? env.FOCUS_NFE_SIMULATOR_URL : null,
    webhook: env.FOCUS_NFE_WEBHOOK_AUTH
      ? { authorization: env.FOCUS_NFE_WEBHOOK_AUTH, ...(env.FOCUS_NFE_WEBHOOK_HEADER ? { headerName: env.FOCUS_NFE_WEBHOOK_HEADER } : {}) }
      : null,
  });
}
