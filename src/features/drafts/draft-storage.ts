/**
 * Armazenamento de rascunhos de formulário (F1-H1).
 *
 * - Chave: `dz23:draft:<tenantId>:<companyId>:<userId>:<formKey>`. O escopo faz parte da chave,
 *   então um rascunho criado na empresa A nunca é lido na empresa B (risco 1 do plano).
 * - Vale 7 dias; vencido é apagado na leitura.
 * - Campos da lista `NEVER_SAVED_FIELD_PATTERNS` (senha, token, cartão, segredo, certificado...)
 *   nunca chegam ao storage, em qualquer nível do objeto.
 * - F2-FIX13: o formulário pode passar a lista fechada do que PODE ir (`savedFields`): só ela é gravada.
 * - `clearDrafts()` é a função pública para a troca de empresa e o logout limparem rascunhos.
 */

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
  const store = storage();
  if (!store) return;
  const payload: StoredDraft<T> = { version: 1, savedAt: Date.now(), ...(day ? { day } : {}), values: stripNeverSavedFields(pickSavedFields(values, savedFields), sensitiveFields) };
  try {
    store.setItem(buildDraftKey(scope, formKey), JSON.stringify(payload));
  } catch {
    // Storage cheio ou bloqueado: o rascunho é conveniência, o formulário segue funcionando.
  }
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
  const draft = readDraft<T>(scope, formKey);
  if (!draft) return null;
  const store = storage();
  const key = buildDraftKey(scope, formKey);
  const values = stripNeverSavedFields(pickSavedFields(draft.values, options.savedFields), options.sensitiveFields ?? []);
  if (JSON.stringify(values) === JSON.stringify(draft.values)) return draft;
  try {
    if (isPlainObject(values) && Object.keys(values).length === 0) {
      store?.removeItem(key);
      return null;
    }
    store?.setItem(key, JSON.stringify({ ...draft, values } satisfies StoredDraft<T>));
  } catch {
    // Storage bloqueado: o formulário recebe só o permitido do mesmo jeito.
  }
  return { ...draft, values };
}

function readDraft<T>(scope: DraftScope, formKey: string): StoredDraft<T> | null {
  const store = storage();
  if (!store) return null;
  const key = buildDraftKey(scope, formKey);
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredDraft<T>>;
    if (parsed.version !== 1 || typeof parsed.savedAt !== "number" || !isPlainObject(parsed.values)) {
      store.removeItem(key);
      return null;
    }
    if (Date.now() - parsed.savedAt > DRAFT_TTL_MS) {
      store.removeItem(key);
      return null;
    }
    return parsed as StoredDraft<T>;
  } catch {
    store.removeItem(key);
    return null;
  }
}

export function removeDraft(scope: DraftScope, formKey: string): void {
  try {
    storage()?.removeItem(buildDraftKey(scope, formKey));
  } catch {
    // ignorado: nada a remover
  }
}

/**
 * Apaga rascunhos. Sem filtro, apaga todos (logout). Com filtro, só os que batem com cada campo
 * informado (ex.: `{ companyId }` da empresa que está sendo deixada). Devolve quantos apagou.
 * Também avisa os formulários montados (evento `dz23:drafts-cleared`) para voltarem ao estado inicial.
 */
export function clearDrafts(filter: Partial<DraftScope> = {}): number {
  const store = storage();
  if (!store) return 0;
  const enc = (value: string | undefined) => (value === undefined ? undefined : encodeURIComponent(value));
  const wanted = [enc(filter.tenantId), enc(filter.companyId), enc(filter.userId)];
  const toRemove: string[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (!key?.startsWith(DRAFT_KEY_PREFIX)) continue;
    const parts = key.slice(DRAFT_KEY_PREFIX.length).split(":");
    const matches = wanted.every((value, position) => value === undefined || parts[position] === value);
    if (matches) toRemove.push(key);
  }
  for (const key of toRemove) store.removeItem(key);
  // FIX-AUD-W8: avisa mesmo sem nada gravado: o que foi digitado há menos de 1 s ainda está pendente no formulário aberto e seria
  // gravado ao desmontar, depois do logout ou da troca de empresa.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(DRAFTS_CLEARED_EVENT, { detail: filter }));
  }
  return toRemove.length;
}

export const DRAFTS_CLEARED_EVENT = "dz23:drafts-cleared";
