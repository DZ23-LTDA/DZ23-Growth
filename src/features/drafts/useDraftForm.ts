import { useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { useAuthStore } from "@/stores/authStore";

import { businessDateOf } from "../../../backend/shared/src/business-date";

import {
  DRAFTS_CLEARED_EVENT,
  DRAFTS_FLUSH_EVENT,
  DRAFTS_OPENED_EVENT,
  loadDraft,
  openDrafts,
  removeDraft,
  removeUnchangedDraft,
  saveDraft,
  type DraftScope,
} from "./draft-storage";
import { fetchDraftKey } from "./draft-key-client";

export const DRAFT_AUTOSAVE_MS = 1000;

export interface UseDraftFormOptions<T> {
  /** Identifica o formulário dentro da empresa. Para edição, inclua o id do registro (`contratos:editar:<id>`). */
  formKey: string;
  /** Valores de partida. Mudança de conteúdo (não de referência) recarrega o formulário. */
  initial: T;
  /** Campos deste formulário que nunca vão para o rascunho, além da lista global. */
  sensitiveFields?: readonly (keyof T & string)[];
  /**
   * F2-FIX13 (LGPD): lista fechada dos campos que PODEM ir para o rascunho do navegador. Com ela, só
   * esses campos são gravados (formulário de dado pessoal guarda só o que não identifica ninguém).
   */
  savedFields?: readonly (keyof T & string)[];
  /** Falso enquanto o diálogo está fechado: nada é gravado e, ao ficar verdadeiro, o formulário recarrega. */
  active?: boolean;
  /**
   * FIX-F6-FINAL (P-F6-05): o dia da empresa (`useBusinessDay`), nos formulários que sugerem o dia de hoje. O rascunho guarda de que dia são
   * as datas sugeridas; ao reabrir em outro dia, `useDraftDay` pergunta qual vale.
   */
  day?: { today: string; timeZone: string | null };
}

export interface DraftConfirmation {
  open: boolean;
  keepEditing: () => void;
  discard: () => void;
}

export interface DraftForm<T> {
  values: T;
  setValues: Dispatch<SetStateAction<T>>;
  /** Há mudança de fato em relação ao inicial ("" conta como não preenchido). */
  isDirty: boolean;
  /** O formulário abriu com um rascunho recuperado. */
  hasRestoredDraft: boolean;
  /** Dia das datas sugeridas no rascunho recuperado, enquanto a pessoa não decidiu qual data vale; `null` = nada a decidir. */
  draftDay: string | null;
  /** A pessoa decidiu: o rascunho passa a ser de hoje e a pergunta não volta. */
  settleDraftDay: () => void;
  /** Volta ao inicial e apaga o rascunho. */
  discardDraft: () => void;
  /** Chame depois de salvar com sucesso: apaga o rascunho e marca o formulário como limpo. */
  clearOnSave: () => void;
  /** A tela se preencheu sozinha (o dia de hoje, o padrão da empresa): isto passa a ser o ponto de partida. O rascunho guardado não é tocado. */
  rebase: () => void;
  /** Fecha direto se não houver mudança; se houver, abre o "Descartar edições?". */
  requestClose: (onClose: () => void, onCancel?: () => void) => void;
  /** Estado do "Descartar edições?" — renderizado por `DraftFormGuard`. */
  confirmation: DraftConfirmation;
  /** Ativo (diálogo aberto / tela montada). Usado pelo bloqueio de troca de rota. */
  active: boolean;
}

function normalize(value: unknown): unknown {
  if (value === "" || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) return value.map(normalize);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = normalize((value as Record<string, unknown>)[key]);
      if (item !== undefined) out[key] = item;
    }
    return out;
  }
  return value;
}

/** Assinatura estável para comparação profunda (chaves ordenadas, vazio = ausente). */
export function draftSignature(value: unknown): string {
  return JSON.stringify(normalize(value)) ?? "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Escopo do rascunho: empresa e workspace ativos e o usuário. `null` = não grava nada. */
export function useDraftScope(): DraftScope | null {
  const ctx = useContext(TenantContext);
  const authUserId = useAuthStore((state) => state.user?.id ?? null);
  const tenantId = ctx?.tenant.workspace.id ?? "";
  const companyId = ctx?.tenant.company.id ?? "";
  const userId = ctx?.tenant.membership.userId || authUserId || "";
  return useMemo(
    () => (tenantId && companyId && userId ? { tenantId, companyId, userId } : null),
    [tenantId, companyId, userId],
  );
}

function matchesScope(filter: Partial<DraftScope>, scope: DraftScope): boolean {
  return (["tenantId", "companyId", "userId"] as const).every((field) => filter[field] === undefined || filter[field] === scope[field]);
}

interface InternalState<T> {
  sourceKey: string;
  values: T;
  baselineSignature: string;
  restored: boolean;
  /** De quando são as datas do rascunho recuperado; `null` = formulário novo ou já decidido. */
  origin: { day: string | null; savedAt: number } | null;
}

interface PendingClose {
  onClose: () => void;
  onCancel?: () => void;
}

/**
 * Padrão único de rascunho e descarte dos formulários (F1-H1).
 * Rascunho salvo 1 s depois da última mudança, na chave da empresa/usuário (ver `draft-storage`).
 */
export function useDraftForm<T>({ formKey, initial, sensitiveFields, savedFields, active = true, day }: UseDraftFormOptions<T>): DraftForm<T> {
  const scope = useDraftScope();
  const initialSignature = draftSignature(initial);
  const [clearTick, setClearTick] = useState(0);
  const scopeSignature = scope ? `${scope.tenantId}|${scope.companyId}|${scope.userId}` : "sem-escopo";
  const sourceKey = active
    ? `on|${scopeSignature}|${formKey}|${initialSignature}|${clearTick}`
    : `off|${formKey}|${initialSignature}`;

  const initialRef = useRef(initial);
  initialRef.current = initial;
  const sensitive = useMemo(() => (sensitiveFields ?? []) as readonly string[], [sensitiveFields]);
  const saved = useMemo(() => savedFields as readonly string[] | undefined, [savedFields]);

  const build = (): InternalState<T> => {
    const base = initialRef.current;
    if (active && scope) {
      // F2-FIX17: o rascunho antigo passa pelo mesmo filtro da gravação (e é regravado/apagado no storage).
      const draft = loadDraft<Partial<T>>(scope, formKey, { savedFields: saved, sensitiveFields: sensitive });
      if (draft && isPlainObject(base)) {
        const values = { ...base, ...draft.values } as T;
        if (draftSignature(values) !== initialSignature) {
          return { sourceKey, values, baselineSignature: initialSignature, restored: true, origin: { day: draft.day ?? null, savedAt: draft.savedAt } };
        }
      }
    }
    return { sourceKey, values: base, baselineSignature: initialSignature, restored: false, origin: null };
  };

  const [state, setState] = useState<InternalState<T>>(build);
  let current = state;
  if (state.sourceKey !== sourceKey) {
    // Troca de empresa, de formulário, de inicial ou reabertura: recarrega na mesma renderização,
    // para nenhum efeito ver os valores antigos com a chave nova.
    current = build();
    setState(current);
  }

  const values = current.values;
  const isDirty = draftSignature(values) !== current.baselineSignature;
  const canPersist = active && scope !== null;

  // Rascunho gravado antes de existir `day`: vale o dia da empresa em que ele foi salvo.
  const { origin } = current;
  const timeZone = day?.timeZone ?? null;
  const draftDay = day && origin ? origin.day ?? (timeZone ? businessDateOf(new Date(origin.savedAt), timeZone) : null) : null;
  // Sem decisão, o rascunho continua sendo do dia de antes: fechar e abrir de novo pergunta outra vez.
  const markedDay = (draftDay ?? day?.today) || undefined;

  // Rascunho pendente (ainda não gravado), para gravar ao desmontar ou fechar a aba.
  const pendingRef = useRef<{ scope: DraftScope; formKey: string; values: T; sensitive: readonly string[]; saved: readonly string[] | undefined; day: string | undefined } | null>(null);

  // FIX-AUD-W8: valores já salvos ou descartados não voltam a virar rascunho. Entre o salvar e o React limpar os efeitos ainda podem
  // rodar o timer de 1 s e o efeito da última mudança; sem isto, a conta já salva voltava como "Recuperamos o que você estava preenchendo".
  // Compara a referência, não o conteúdo: digitar o mesmo de novo (ou "criar outro igual") é preenchimento novo e tem rascunho.
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const forgottenRef = useRef<{ values: T } | null>(null);
  const forgetPending = useCallback(() => {
    forgottenRef.current = { values: valuesRef.current };
    pendingRef.current = null;
  }, []);

  // SEG-13: a chave vem do servidor. Se o formulário abriu antes dela e ninguém mexeu, ele recarrega com o que havia. Sem rascunho, fica como está:
  // recarregar tiraria o que a tela já preencheu sozinha.
  const dirtyRef = useRef(isDirty);
  const filterRef = useRef({ savedFields: saved, sensitiveFields: sensitive });
  filterRef.current = { savedFields: saved, sensitiveFields: sensitive };
  dirtyRef.current = isDirty;
  useEffect(() => {
    if (!canPersist || !scope) return;
    const onOpened = (event: Event) => {
      if (!matchesScope((event as CustomEvent<DraftScope>).detail, scope) || dirtyRef.current) return;
      if (loadDraft(scope, formKey, filterRef.current)) setClearTick((tick) => tick + 1);
    };
    window.addEventListener(DRAFTS_OPENED_EVENT, onOpened);
    void openDrafts(scope, fetchDraftKey);
    return () => window.removeEventListener(DRAFTS_OPENED_EVENT, onOpened);
  }, [canPersist, scope, formKey]);

  useEffect(() => {
    if (!canPersist || !scope) {
      pendingRef.current = null;
      return;
    }
    if (!isDirty || forgottenRef.current?.values === values) {
      pendingRef.current = null;
      if (forgottenRef.current?.values === values) removeDraft(scope, formKey);
      else removeUnchangedDraft(scope, formKey);
      return;
    }
    const payload = { scope, formKey, values, sensitive, saved, day: markedDay };
    pendingRef.current = payload;
    const timer = window.setTimeout(() => {
      if (pendingRef.current !== payload) return;
      pendingRef.current = null;
      saveDraft(payload.scope, payload.formKey, payload.values, payload.sensitive, payload.saved, payload.day);
    }, DRAFT_AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [canPersist, scope, formKey, values, isDirty, sensitive, saved, markedDay]);

  useEffect(() => {
    const flush = () => {
      const pending = pendingRef.current;
      if (pending) saveDraft(pending.scope, pending.formKey, pending.values, pending.sensitive, pending.saved, pending.day);
    };
    // A sessão que o servidor encerrou grava o que falta antes de a tela perder a empresa e a pessoa.
    window.addEventListener(DRAFTS_FLUSH_EVENT, flush);
    // Cifrar leva um instante, e a página que já está fechando não espera: grava assim que a aba sai da frente. No celular é o último aviso que chega.
    const onHidden = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener(DRAFTS_FLUSH_EVENT, flush);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  // `clearDrafts()` (troca de empresa, logout) zera os formulários abertos do escopo apagado.
  useEffect(() => {
    if (!scope) return;
    const onCleared = (event: Event) => {
      const filter = ((event as CustomEvent<Partial<DraftScope>>).detail ?? {}) as Partial<DraftScope>;
      if (!matchesScope(filter, scope)) return;
      forgetPending();
      setClearTick((tick) => tick + 1);
    };
    window.addEventListener(DRAFTS_CLEARED_EVENT, onCleared);
    return () => window.removeEventListener(DRAFTS_CLEARED_EVENT, onCleared);
  }, [scope, forgetPending]);

  useEffect(() => {
    if (!active || !isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const pending = pendingRef.current;
      if (pending) saveDraft(pending.scope, pending.formKey, pending.values, pending.sensitive, pending.saved, pending.day);
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [active, isDirty]);

  const setValues = useCallback<Dispatch<SetStateAction<T>>>((action) => {
    setState((prev) => ({
      ...prev,
      values: typeof action === "function" ? (action as (value: T) => T)(prev.values) : action,
    }));
  }, []);

  const discardDraft = useCallback(() => {
    forgetPending();
    if (scope) removeDraft(scope, formKey);
    setState((prev) => ({ ...prev, values: initialRef.current, baselineSignature: draftSignature(initialRef.current), restored: false, origin: null }));
  }, [scope, formKey, forgetPending]);

  const clearOnSave = useCallback(() => {
    forgetPending();
    if (scope) removeDraft(scope, formKey);
    setState((prev) => ({ ...prev, baselineSignature: draftSignature(prev.values), restored: false, origin: null }));
  }, [scope, formKey, forgetPending]);

  const rebase = useCallback(() => {
    setState((prev) => ({ ...prev, baselineSignature: draftSignature(prev.values), restored: false, origin: null }));
  }, []);

  const settleDraftDay = useCallback(() => setState((prev) => ({ ...prev, origin: null })), []);

  const [pendingClose, setPendingClose] = useState<PendingClose | null>(null);

  const requestClose = useCallback((onClose: () => void, onCancel?: () => void) => {
    if (!isDirty) {
      onClose();
      return;
    }
    setPendingClose({ onClose, onCancel });
  }, [isDirty]);

  const confirmation = useMemo<DraftConfirmation>(() => ({
    open: pendingClose !== null,
    keepEditing: () => {
      pendingClose?.onCancel?.();
      setPendingClose(null);
    },
    discard: () => {
      const close = pendingClose?.onClose;
      setPendingClose(null);
      discardDraft();
      close?.();
    },
  }), [pendingClose, discardDraft]);

  return {
    values,
    setValues,
    isDirty,
    hasRestoredDraft: current.restored,
    draftDay,
    settleDraftDay,
    discardDraft,
    clearOnSave,
    rebase,
    requestClose,
    confirmation,
    active,
  };
}

/**
 * Setter de um pedaço do rascunho, para formulários com mais de um estado
 * (ex.: `form` e `skillFields`) guardados num `useDraftForm` só.
 */
export function draftFieldSetter<T, K extends keyof T>(
  setValues: Dispatch<SetStateAction<T>>,
  key: K,
): Dispatch<SetStateAction<T[K]>> {
  return (action) =>
    setValues((prev) => ({
      ...prev,
      [key]: typeof action === "function" ? (action as (value: T[K]) => T[K])(prev[key]) : action,
    }));
}
