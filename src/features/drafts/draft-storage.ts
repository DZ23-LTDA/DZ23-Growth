/**
 * Armazenamento de rascunhos de formulário (F1-H1).
 *
 * - Chave: `dz23:draft:<tenantId>:<companyId>:<userId>:<formKey>`. O escopo faz parte da chave,
 *   então um rascunho criado na empresa A nunca é lido na empresa B (risco 1 do plano).
 * - SEG-13: no navegador só existe cifrado (`draft-vault`). A chave vem do servidor, depois do login, só para a mesma pessoa na mesma
 *   empresa, e vive na memória da aba: sem entrar, ninguém lê. Enquanto a sessão está aberta, os formulários leem e gravam na memória.
 * - Vale 7 dias; vencido é apagado ao abrir o sistema, de hora em hora e na leitura (`purgeExpiredDrafts`).
 * - Campos da lista `NEVER_SAVED_FIELD_PATTERNS` (senha, token, cartão, segredo, certificado...)
 *   nunca chegam ao storage, em qualquer nível do objeto.
 * - F2-FIX13: o formulário pode passar a lista fechada do que PODE ir (`savedFields`): só ela é gravada.
 * - `clearDrafts()` é a função pública para a troca de empresa e o logout limparem rascunhos.
 * - `keepDraftsOf()` é a da sessão que o servidor encerrou (senha, papel ou permissão que mudou): a pessoa não pediu para sair, então
 *   o que ela preenchia fica, só dela. Outra pessoa que entre no mesmo navegador apaga (`session-cache-guard`).
 */

import { openSealed, sealDraft, sealedAt, type DraftKey } from "./draft-vault";

export interface DraftScope {
  tenantId: string;
  companyId: string;
  userId: string;
}

export interface StoredDraft<T = unknown> {
  version: 1;
  savedAt: number;
  /** FIX-F6-FINAL: o dia da empresa a que as datas sugeridas deste rascunho pertencem (AAAA-MM-DD). Ausente nos antigos e sem fuso. */
  day?: string;
  values: T;
}

export const DRAFT_KEY_PREFIX = "dz23:draft:";
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Nomes de campo que nunca são salvos em rascunho. Vale para o nome do campo em qualquer nível
 * (objetos aninhados e listas). Prefere excluir demais a vazar: um campo parecido com cartão
 * também fica de fora.
 */
export const NEVER_SAVED_FIELD_PATTERNS: readonly RegExp[] = [
  /senha/i,
  /pass(word|wd)?$/i,
  /password/i,
  /token/i,
  /segredo/i,
  /secret/i,
  /certificad/i,
  /certificate/i,
  /cart[aã]o/i,
  /card/i,
  /cvv/i,
  /cvc/i,
  /c[oó]digo_?de_?seguran[cç]a/i,
  /codigoSeguranca/i,
  /security_?code/i,
  /^pin$/i,
  /api_?key/i,
  /chave_?(privada|secreta|api)/i,
  /private_?key/i,
  /^otp$/i,
  /totp/i,
  /recovery_?code/i,
];

export function isNeverSavedField(name: string): boolean {
  return NEVER_SAVED_FIELD_PATTERNS.some((pattern) => pattern.test(name));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** Copia `values` sem os campos proibidos e sem os `extra` declarados pelo formulário. */
export function stripNeverSavedFields<T>(values: T, extra: readonly string[] = []): T {
  const extraSet = new Set(extra);
  const walk = (value: unknown, topLevel: boolean): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, false));
    if (!isPlainObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (isNeverSavedField(key)) continue;
      if (topLevel && extraSet.has(key)) continue;
      out[key] = walk(item, false);
    }
    return out;
  };
  return walk(values, true) as T;
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** O que a sessão aberta preenche, por chave do storage. Some com a sessão. */
const drafts = new Map<string, StoredDraft>();
/** Cofres desta sessão, por pessoa e empresa. `null` = a chave ainda não chegou (ou não há servidor): só na memória. */
const vaults = new Map<string, DraftKey | null>();
const opening = new Map<string, { turn: symbol; task: Promise<void> }>();
/** Última gravação pedida por chave: a que terminar de cifrar depois de um apagar, ou de outra mais nova, não grava. */
const writes = new Map<string, symbol>();

const vaultOf = (key: string) => key.split(":").slice(0, 5).join(":");

function draftKeys(): string[] {
  const store = storage();
  const keys = new Set([...drafts.keys(), ...writes.keys()]);
  for (let index = 0; store && index < store.length; index += 1) {
    const key = store.key(index);
    if (key?.startsWith(DRAFT_KEY_PREFIX)) keys.add(key);
  }
  return [...keys];
}

function forget(key: string): void {
  drafts.delete(key);
  writes.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // Storage bloqueado: também não há rascunho gravado.
  }
}

function persist(key: string, draft: StoredDraft): void {
  const vault = vaults.get(vaultOf(key));
  if (!vault) return;
  const turn = Symbol(key);
  writes.set(key, turn);
  void sealDraft(vault, key, draft.savedAt, JSON.stringify(draft)).then((sealed) => {
    if (writes.get(key) === turn) storage()?.setItem(key, sealed);
  }).catch(() => {
    // Storage cheio ou bloqueado: o rascunho é conveniência, o formulário segue funcionando.
  }).finally(() => {
    if (writes.get(key) === turn) writes.delete(key);
  });
}

async function readSealed(vault: DraftKey, key: string, sealed: string): Promise<StoredDraft | null> {
  try {
    const parsed = JSON.parse(await openSealed(vault, key, sealed)) as Partial<StoredDraft>;
    return parsed.version === 1 && typeof parsed.savedAt === "number" && isPlainObject(parsed.values) ? parsed as StoredDraft : null;
  } catch {
    return null;
  }
}

/**
 * Abre os rascunhos da pessoa na empresa, com a chave que o servidor entrega à sessão dela. Os que não abrem com ela são apagados.
 * Sem servidor ou com falha de rede, o rascunho fica só na memória e a próxima abertura tenta de novo.
 */
export function openDrafts(scope: DraftScope, fetchKey: (scope: DraftScope) => Promise<DraftKey | null>): Promise<void> {
  const vaultId = vaultOf(buildDraftKey(scope, ""));
  if (vaults.get(vaultId)) return Promise.resolve();
  const running = opening.get(vaultId);
  if (running) return running.task;
  vaults.set(vaultId, null);
  const turn = Symbol(vaultId);
  const stillOpen = () => opening.get(vaultId)?.turn === turn;
  const task = (async () => {
    const vault = await fetchKey(scope).catch(() => null);
    if (!vault || !stillOpen()) return;
    const found: Array<[string, StoredDraft | null]> = [];
    for (const key of draftKeys()) {
      const sealed = vaultOf(key) === vaultId ? storage()?.getItem(key) : null;
      if (sealed) found.push([key, await readSealed(vault, key, sealed)]);
    }
    // A sessão acabou enquanto abria: nada entra na memória.
    if (!stillOpen()) return;
    vaults.set(vaultId, vault);
    // O que foi digitado enquanto a chave vinha é mais novo que o guardado: vale e passa a ficar.
    for (const [key, draft] of drafts) if (vaultOf(key) === vaultId) persist(key, draft);
    for (const [key, draft] of found) {
      if (drafts.has(key)) continue;
      if (draft) drafts.set(key, draft);
      else forget(key);
    }
    window.dispatchEvent(new CustomEvent(DRAFTS_OPENED_EVENT, { detail: scope }));
  })().finally(() => {
    if (stillOpen()) opening.delete(vaultId);
  });
  opening.set(vaultId, { turn, task });
  return task;
}

/** A sessão acabou: a chave e o que estava aberto saem da memória. No navegador fica só o cifrado. */
export function lockDrafts(): void {
  vaults.clear();
  opening.clear();
  drafts.clear();
}

/** Quantas gravações ainda estão sendo cifradas. */
export const pendingDraftWrites = () => writes.size;

/** Apaga o que passou de 7 dias e o que não está cifrado (versões antigas), de quem quer que seja, sem precisar de login. */
export function purgeExpiredDrafts(): void {
  const store = storage();
  if (!store) return;
  for (const key of draftKeys()) {
    const sealed = store.getItem(key);
    if (sealed === null) continue;
    const at = sealedAt(sealed);
    if (at === null || Date.now() - at > DRAFT_TTL_MS) forget(key);
  }
}

/** Outra aba da mesma pessoa gravou ou apagou: esta acompanha, para não oferecer de novo o que lá já foi salvo. */
export function followDraft(key: string, sealed: string | null): void {
  const vault = vaults.get(vaultOf(key));
  if (!key.startsWith(DRAFT_KEY_PREFIX) || !vault) return;
  writes.delete(key);
  if (sealed === null) {
    drafts.delete(key);
    return;
  }
  void readSealed(vault, key, sealed).then((draft) => {
    if (draft && vaults.get(vaultOf(key)) === vault && storage()?.getItem(key) === sealed) drafts.set(key, draft);
  });
}

export function buildDraftKey(scope: DraftScope, formKey: string): string {
  const part = (value: string) => encodeURIComponent(value);
  return `${DRAFT_KEY_PREFIX}${part(scope.tenantId)}:${part(scope.companyId)}:${part(scope.userId)}:${formKey}`;
}

/**
 * F2-FIX13 (LGPD): com `savedFields` (lista fechada), SÓ esses campos do primeiro nível vão para o
 * storage — formulário de dado pessoal (cadastro de pessoa) guarda no navegador só o que não identifica
 * ninguém; o resto nunca é gravado. Sem a lista, vale a regra antiga (tudo menos os proibidos).
 */
export function pickSavedFields<T>(values: T, savedFields?: readonly string[]): T {
  if (!savedFields || !isPlainObject(values)) return values;
  const allowed = new Set(savedFields);
  return Object.fromEntries(Object.entries(values).filter(([key]) => allowed.has(key))) as T;
}

export function saveDraft<T>(scope: DraftScope, formKey: string, values: T, sensitiveFields: readonly string[] = [], savedFields?: readonly string[], day?: string): void {
  const key = buildDraftKey(scope, formKey);
  // Sem sessão aberta (ou depois de ela acabar) nada é guardado, nem na memória.
  if (!vaults.has(vaultOf(key))) return;
  const payload: StoredDraft<T> = { version: 1, savedAt: Date.now(), ...(day ? { day } : {}), values: stripNeverSavedFields(pickSavedFields(values, savedFields), sensitiveFields) };
  drafts.set(key, payload);
  persist(key, payload);
}

export interface LoadDraftOptions {
  /** Lista fechada do formulário (a mesma do `saveDraft`). */
  savedFields?: readonly string[];
  /** Campos do formulário que nunca vão para o rascunho (a mesma do `saveDraft`). */
  sensitiveFields?: readonly string[];
}

/**
 * F2-FIX17 (LGPD): rascunho gravado por versão antiga (antes da lista fechada da FIX13, ou com campo hoje
 * proibido) passa pelo MESMO filtro do `saveDraft` ao ser lido. Se algo saiu, o storage é regravado só com
 * o permitido (mesma data, o prazo de 7 dias não recomeça); se não sobrou nada, o rascunho é apagado.
 */
export function loadDraft<T = unknown>(scope: DraftScope, formKey: string, options: LoadDraftOptions = {}): StoredDraft<T> | null {
  const key = buildDraftKey(scope, formKey);
  const draft = drafts.get(key) as StoredDraft<T> | undefined;
  if (!draft) return null;
  if (Date.now() - draft.savedAt > DRAFT_TTL_MS) {
    forget(key);
    return null;
  }
  const values = stripNeverSavedFields(pickSavedFields(draft.values, options.savedFields), options.sensitiveFields ?? []);
  if (JSON.stringify(values) === JSON.stringify(draft.values)) return draft;
  if (isPlainObject(values) && Object.keys(values).length === 0) {
    forget(key);
    return null;
  }
  const allowed = { ...draft, values };
  drafts.set(key, allowed);
  persist(key, allowed);
  return allowed;
}

export function removeDraft(scope: DraftScope, formKey: string): void {
  forget(buildDraftKey(scope, formKey));
}

/** O formulário está sem mudança. Antes de a chave chegar isso não quer dizer que não haja rascunho a recuperar: o cifrado espera. */
export function removeUnchangedDraft(scope: DraftScope, formKey: string): void {
  const key = buildDraftKey(scope, formKey);
  if (vaults.get(vaultOf(key))) forget(key);
  else drafts.delete(key);
}

/**
 * Apaga rascunhos. Sem filtro, apaga todos (logout). Com filtro, só os que batem com cada campo
 * informado (ex.: `{ companyId }` da empresa que está sendo deixada). Devolve quantos apagou.
 * Também avisa os formulários montados (evento `dz23:drafts-cleared`) para voltarem ao estado inicial.
 */
export function clearDrafts(filter: Partial<DraftScope> = {}): number {
  const enc = (value: string | undefined) => (value === undefined ? undefined : encodeURIComponent(value));
  const wanted = [enc(filter.tenantId), enc(filter.companyId), enc(filter.userId)];
  const toRemove = draftKeys().filter((key) => {
    const parts = key.slice(DRAFT_KEY_PREFIX.length).split(":");
    return wanted.every((value, position) => value === undefined || parts[position] === value);
  });
  for (const key of toRemove) forget(key);
  // FIX-AUD-W8: avisa mesmo sem nada gravado: o que foi digitado há menos de 1 s ainda está pendente no formulário aberto e seria
  // gravado ao desmontar, depois do logout ou da troca de empresa.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(DRAFTS_CLEARED_EVENT, { detail: filter }));
  }
  return toRemove.length;
}

/**
 * Grava já o que ainda esperava o 1 s do salvamento, apaga os rascunhos de qualquer outra pessoa e devolve quantos de `userId` ficaram.
 */
export function keepDraftsOf(userId: string): number {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DRAFTS_FLUSH_EVENT));
  let kept = 0;
  for (const key of draftKeys()) {
    if (key.slice(DRAFT_KEY_PREFIX.length).split(":")[2] !== encodeURIComponent(userId)) forget(key);
    // Só na memória (a chave não chegou): não fica, então também não se promete.
    else if (writes.has(key) || storage()?.getItem(key)) kept += 1;
  }
  return kept;
}

export const DRAFTS_CLEARED_EVENT = "dz23:drafts-cleared";
export const DRAFTS_FLUSH_EVENT = "dz23:drafts-flush";
/** A chave chegou: o formulário que abriu antes dela pode recuperar o que havia. */
export const DRAFTS_OPENED_EVENT = "dz23:drafts-opened";
