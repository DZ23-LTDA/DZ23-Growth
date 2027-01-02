/**
 * F4-D3b (DEC-69, ONB-030 a 033 e ONB-014): resposta do `open_notas_br` v2 → `ProviderOutcome` da porta.
 *
 *  - o estado canônico vem SEMPRE de `mapProviderStatus('open_notas_br', ...)` (D1b): "autorizada" só com a prova
 *    completa do modelo (catálogo único `fiscal-document-models.ts`); aqui só se extraem os campos da prova;
 *  - a chave da prova tem de ser do emitente do contexto (CNPJ nas posições da chave) e a resposta tem de ser da mesma
 *    referência pedida: senão `situacao_incerta` (nunca nota de outra empresa como se fosse desta);
 *  - `apurado_pela_autoridade` (ONB-014) é comparado com o cálculo do DZ23 (`conferencia_dz23`): divergência vira
 *    AVISO em `warnings` e NUNCA muda o estado;
 *  - `raw` é o corpo sem segredo e sem XML.
 */
import { mapProviderStatus, assertEnvironmentAuthority, authorityFor } from '../../status-mapping.js';
import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalEnvironment,
  ProviderContext,
  ProviderEventOutcome,
  ProviderOutcome,
  ProviderRejection,
} from '../../fiscal-provider.port.js';
import { FISCAL_MODEL_INFO, modelHasAccessKey } from '../../../../../../shared/src/fiscal-document-models.js';

export type OpenNotasWarning =
  | { code: 'APURADO_PELA_AUTORIDADE_DIVERGENTE'; tag: string; dz23: number; autoridade: number; message: string }
  /** R27-B0: dado que o DZ23 tem e o contrato do emissor não recebe; a nota sai sem ele. */
  | { code: 'DADO_SEM_LUGAR_NO_EMISSOR'; tag: string; message: string };

/** Resultado do adaptador v2: o `ProviderOutcome` da porta + avisos (sem mudar o estado). */
export interface OpenNotasV2Outcome extends ProviderOutcome {
  warnings: OpenNotasWarning[];
}

const SECRET_FIELD = /senha|password|token|api[_-]?key|apikey|pfx|segredo|secret|^csc$|authorization|cookie/iu;
const DROP_FIELDS: ReadonlySet<string> = new Set(['xml', 'xml_autorizado', 'pdf']);
const MAX_RAW_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Corpo do provedor sem segredo, sem XML/PDF embutido e com profundidade limitada. */
export function sanitizeOpenNotasV2(value: unknown, depth = 0): Record<string, unknown> {
  if (!isRecord(value) || depth > MAX_RAW_DEPTH) return {};
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_FIELD.test(key) || DROP_FIELDS.has(key)) continue;
    if (isRecord(item)) out[key] = sanitizeOpenNotasV2(item, depth + 1);
    else if (Array.isArray(item)) out[key] = item.slice(0, 50).map((entry) => (isRecord(entry) ? sanitizeOpenNotasV2(entry, depth + 1) : entry));
    else if (typeof item === 'string') out[key] = item.slice(0, 2_000);
    else out[key] = item;
  }
  return out;
}

function proofText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** CNPJ/CPF dentro da chave: 44 posições → 7–20; NFS-e Nacional (50, `TSChaveNFSe`) → 10–23. */
function emitterInKey(type: DocumentKind, key: string): string | null {
  if (type === 'nfse_nacional') return key.length === 50 ? key.slice(9, 23) : null;
  return key.length === 44 ? key.slice(6, 20) : null;
}

function sameEmitter(type: DocumentKind, key: string, emitter: string): boolean {
  const found = emitterInKey(type, key);
  if (found === null) return false;
  const expected = emitter.toUpperCase();
  // CPF na chave vem com zeros à esquerda (14 posições).
  return found === expected || found === expected.padStart(14, '0');
}

export type AuthorityWarning = Extract<OpenNotasWarning, { code: 'APURADO_PELA_AUTORIDADE_DIVERGENTE' }>;

/** Compara o apurado pela autoridade com o cálculo do DZ23 (só as tags presentes nos dois). */
export function authorityDivergences(expected: Readonly<Record<string, number>>, body: Record<string, unknown>): AuthorityWarning[] {
  const apurado = body.apurado_pela_autoridade;
  if (!isRecord(apurado)) return [];
  const out: AuthorityWarning[] = [];
  for (const [tag, dz23] of Object.entries(expected)) {
    const autoridade = apurado[tag];
    if (typeof autoridade !== 'number' || !Number.isSafeInteger(autoridade) || autoridade === dz23) continue;
    out.push({
      code: 'APURADO_PELA_AUTORIDADE_DIVERGENTE',
      tag,
      dz23,
      autoridade,
      message: `A autoridade apurou ${tag} = ${autoridade} centavos e o cálculo do DZ23 deu ${dz23}. A nota segue no estado informado; confira a regra fiscal com o contador.`,
    });
  }
  return out;
}

/** Número e série de uma chave de 44 posições (MOC 7.0 2.2.6.2: série 23–25, número 26–34). */
function numberFromKey(key: string): { number: string; series: string } | null {
  if (key.length !== 44) return null;
  return { series: String(Number(key.slice(22, 25))), number: String(Number(key.slice(25, 34))) };
}

export function outcomeFromV2(
  ctx: ProviderContext,
  type: DocumentKind,
  body: Record<string, unknown>,
  httpStatus: number,
  options: { reference?: string; expected?: Readonly<Record<string, number>>; providerStatus?: string; forced?: CanonicalFiscalStatus } = {},
): OpenNotasV2Outcome {
  let status: CanonicalFiscalStatus;
  let rejection: ProviderRejection | undefined;
  let providerStatus = options.providerStatus ?? (typeof body.estado === 'string' ? body.estado : `http_${httpStatus}`);
  if (options.forced) {
    status = options.forced;
  } else {
    const mapped = mapProviderStatus('open_notas_br', type, body, httpStatus >= 200 && httpStatus < 300 ? httpStatus : 200, ctx.environment);
    status = mapped.status;
    rejection = mapped.rejection;
    if (options.reference !== undefined && body.referencia !== options.reference) {
      status = 'situacao_incerta';
      rejection = undefined;
      providerStatus = 'referencia_divergente';
    } else if (isRecord(body.rejeicao) && body.rejeicao.codigo === 'AUTORIZACAO_DE_OUTRO_XML') {
      // A chave desta tentativa está autorizada na autoridade com outro conteúdo: existe nota, e emitir de novo poderia duplicá-la.
      status = 'situacao_incerta';
      rejection = undefined;
      providerStatus = 'AUTORIZACAO_DE_OUTRO_XML';
    }
  }

  const prova = isRecord(body.prova) ? body.prova : {};
  const info = FISCAL_MODEL_INFO[type];
  const outcome: OpenNotasV2Outcome = {
    status,
    providerStatus: providerStatus.slice(0, 100),
    httpStatus,
    authority: authorityFor(type, ctx.environment),
    environment: ctx.environment,
    raw: sanitizeOpenNotasV2(body),
    warnings: [],
  };
  if (rejection) outcome.rejection = rejection;

  const key = proofText(prova.chave);
  if (status === 'autorizada' || status === 'cancelada' || status === 'cancelamento_pendente') {
    if (key && !sameEmitter(type, key, ctx.emitterCnpj) && info.proof !== 'numero_codigo_verificacao') {
      outcome.status = 'situacao_incerta';
      outcome.providerStatus = 'chave_de_outro_emitente';
    } else if (info.proof === 'numero_codigo_verificacao') {
      const number = proofText(prova.numero);
      const code = proofText(prova.codigoVerificacao);
      if (number) outcome.number = number;
      if (code) outcome.verificationCode = code;
      const date = proofText(prova.dataEmissao);
      if (date) outcome.authorizedAt = date;
    } else if (key) {
      outcome.accessKey = key;
      if (info.proof === 'chave50_dhproc') {
        const number = proofText(prova.nNFSe);
        if (number) outcome.number = number;
        // NFS-e Nacional: a verificação da nota é a própria chave de 50 posições (NT 008 v1.02 §2.1.1; igual à D3).
        outcome.verificationCode = key;
        const processed = proofText(prova.dhProc);
        if (processed) outcome.authorizedAt = processed;
      } else {
        const parsed = numberFromKey(key);
        if (parsed) {
          outcome.number = parsed.number;
          outcome.series = parsed.series;
        }
        const protocol = proofText(prova.nProt);
        if (protocol) outcome.protocol = protocol;
        const received = proofText(prova.dhRecbto);
        if (received) outcome.authorizedAt = received;
      }
    }
  }
  if (options.expected && Object.keys(options.expected).length > 0) outcome.warnings = authorityDivergences(options.expected, body);
  assertEnvironmentAuthority(outcome.environment, outcome.authority);
  return outcome;
}

const EVENT_STATES: ReadonlySet<string> = new Set(['registrado', 'rejeitado', 'processando', 'situacao_incerta']);

/** `tpAmb` da prova (1 = produção, 2 = homologação) é o do ambiente pedido? Outro valor nunca confere. */
export function tpAmbMatchesEnvironment(tpAmb: unknown, environment: FiscalEnvironment): boolean {
  return (tpAmb === '1' || tpAmb === '2') && (tpAmb === '1') === (environment === 'producao');
}

/**
 * F4-FIX-O8 (item 6): de que é o evento. `documento`: evento de uma nota emitida (o corpo traz o `documento`);
 * `recebido`: manifestação de uma nota recebida (a chave é a pedida); `inutilizacao`: faixa de números (não há chave).
 */
export type EventSubject = { kind: 'documento' } | { kind: 'recebido'; accessKey: string } | { kind: 'inutilizacao' };

/**
 * F4-FIX-O7 (item 3) e F4-FIX-O8 (item 6): a prova do evento é desta nota e deste ambiente? Ambiente: `prova.tpAmb`; num
 * evento de documento, sem ele, o `tpAmb` da autorização do `documento` do mesmo corpo (ONB-032); sem ele, o
 * `documento.ambiente` declarado. Nada para conferir o ambiente → não prova. Chave: modelo com chave de acesso
 * (`modelHasAccessKey`) exige a chave na prova; declarada, tem de ser a da nota (a do `documento`, ou a pedida na
 * manifestação). A inutilização não tem chave.
 */
function eventProofMatches(type: DocumentKind, prova: Record<string, unknown>, body: Record<string, unknown>, environment: FiscalEnvironment, subject: EventSubject): boolean {
  const documento = subject.kind === 'documento' && isRecord(body.documento) ? body.documento : {};
  const autorizacao = isRecord(documento.prova) ? documento.prova : {};
  const tpAmb = proofText(prova.tpAmb) ?? proofText(autorizacao.tpAmb);
  if (tpAmb !== undefined ? !tpAmbMatchesEnvironment(tpAmb, environment) : documento.ambiente !== environment) return false;
  if (subject.kind === 'inutilizacao') return true;
  const chave = proofText(prova.chave);
  if (chave === undefined) return !modelHasAccessKey(type);
  const noteKey = subject.kind === 'recebido' ? subject.accessKey : proofText(autorizacao.chave) ?? proofText(documento.chave);
  return noteKey !== undefined && noteKey === chave;
}

/**
 * Evento (ONB-040): "registrado" só com a prova do evento (tpEvento + protocolo do evento com os dígitos do modelo +
 * cStat de evento registrado 135/136/155 + dhRegEvento; NFS-e: data de processamento) do ambiente pedido e, em modelo
 * com chave, com a chave da nota. Sem prova → `situacao_incerta`.
 */
export function eventOutcomeFromV2(
  type: DocumentKind,
  body: Record<string, unknown>,
  expectedTpEvento: string | null,
  environment: FiscalEnvironment,
  subject: EventSubject = { kind: 'documento' },
): ProviderEventOutcome {
  const raw = sanitizeOpenNotasV2(body);
  const estado = typeof body.estado === 'string' && EVENT_STATES.has(body.estado) ? body.estado : 'situacao_incerta';
  const prova = isRecord(body.prova) ? body.prova : null;
  if (estado === 'rejeitado') {
    const block = isRecord(body.rejeicao) ? body.rejeicao : {};
    return {
      status: 'rejeitado',
      rejection: {
        code: (proofText(block.cStat) ?? proofText(block.codigo) ?? 'rejeitado').slice(0, 60),
        message: (proofText(block.xMotivo) ?? proofText(block.mensagem) ?? 'A autoridade recusou o evento.').slice(0, 500),
      },
      raw,
    };
  }
  if (estado !== 'registrado') return { status: estado as 'processando' | 'situacao_incerta', raw };
  if (!prova) return { status: 'situacao_incerta', raw };
  // FIX-CODEX-O6 (C5): prova de evento que declara outro ambiente (tpAmb) não registra nada nesta nota. F4-FIX-O7 (item 3):
  // falha fechada — o ambiente é o `tpAmb` da prova; sem ele, o da autorização do `documento` que vem no mesmo corpo; sem
  // ele, o `ambiente` declarado do documento. Sem nenhum, ou com a chave da prova que não dá para conferir: incerta.
  // F4-FIX-O8 (item 6): sempre conferido (inutilização e manifestação inclusive); modelo com chave exige a chave.
  if (!eventProofMatches(type, prova, body, environment, subject)) return { status: 'situacao_incerta', raw };
  const info = FISCAL_MODEL_INFO[type];
  const sequence = typeof prova.nSeqEvento === 'number' && Number.isSafeInteger(prova.nSeqEvento) ? prova.nSeqEvento : Number(proofText(prova.nSeqEvento));
  if (info.protocolDigits === null) {
    const at = proofText(prova.dhProc) ?? proofText(prova.dhRegEvento);
    if (!at) return { status: 'situacao_incerta', raw };
    // FIX-O13 (item 7b): a data de processamento continua sendo a prova; o protocolo do evento, quando vem (ONB-052: o XML do
    // evento traz o protocolo do evento), vai para a linha do tempo e para a tela. Fora do formato do banco é ignorado.
    const eventProtocol = proofText(prova.nProt);
    const protocol = eventProtocol !== undefined && /^[0-9A-Za-z./-]{1,60}$/u.test(eventProtocol) ? eventProtocol : undefined;
    return { status: 'registrado', ...(protocol ? { protocol } : {}), registeredAt: at, ...(Number.isSafeInteger(sequence) ? { sequence } : {}), raw };
  }
  const protocol = proofText(prova.nProt);
  const cStat = proofText(prova.cStat);
  const at = proofText(prova.dhRegEvento);
  const tp = proofText(prova.tpEvento);
  const ok = protocol !== undefined && new RegExp(`^\\d{${info.protocolDigits}}$`, 'u').test(protocol)
    && cStat !== undefined && ['135', '136', '155'].includes(cStat) && at !== undefined
    && (expectedTpEvento === null || tp === expectedTpEvento);
  if (!ok) return { status: 'situacao_incerta', raw };
  return { status: 'registrado', protocol, registeredAt: at, ...(Number.isSafeInteger(sequence) ? { sequence } : {}), raw };
}
