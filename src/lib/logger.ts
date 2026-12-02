/**
 * Lightweight dev-only logger with in-memory ring buffer.
 * Backwards compatible with previous `logError/logWarn/logInfo` API.
 *
 * The buffer is used by `/dev/diagnostics` and can be exported for support.
 * In production, only errors are console.error'd; warn/info remain buffered.
 */
// Fora do Vite (specs do Playwright, Node puro) `import.meta.env` não existe: conta como produção.
const isDev = import.meta.env?.DEV === true;

export type LogLevel = "error" | "warn" | "info" | "debug";

export interface LogEntry {
  ts: string;
  level: LogLevel;
  scope: string;
  message: string;
  data?: unknown;
}

const BUFFER_MAX = 200;
const buffer: LogEntry[] = [];
const listeners = new Set<(entries: readonly LogEntry[]) => void>();

function push(entry: LogEntry) {
  buffer.push(entry);
  if (buffer.length > BUFFER_MAX) buffer.splice(0, buffer.length - BUFFER_MAX);
  listeners.forEach((l) => {
    try {
      l(buffer);
    } catch {
      /* ignore */
    }
  });
}

function serialize(args: unknown[]): { message: string; data?: unknown } {
  if (args.length === 0) return { message: "" };
  const [first, ...rest] = args;
  const message = typeof first === "string" ? first : safeStr(first);
  return rest.length ? { message, data: rest.length === 1 ? rest[0] : rest } : { message };
}

function safeStr(v: unknown): string {
  try {
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    return typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const styles: Record<LogLevel, string> = {
  error: "color:#fff;background:#dc2626;padding:2px 6px;border-radius:3px;",
  warn: "color:#111;background:#facc15;padding:2px 6px;border-radius:3px;",
  info: "color:#fff;background:#2563eb;padding:2px 6px;border-radius:3px;",
  debug: "color:#fff;background:#64748b;padding:2px 6px;border-radius:3px;",
};

function fmt(scope: string) {
  return `%c[sofia:${scope}]`;
}

/**
 * F2-FIX14: o token do link de orçamento (`/orcamento/<token>`, `/api/public/quotes/<token>`) dá
 * acesso a aprovar ou recusar o orçamento. Ele nunca entra no registro (buffer, exportação, console):
 * sai como `***` antes de registrar.
 */
const QUOTE_LINK_TOKEN = /(\/orcamento\/|\/api\/public\/quotes\/)[A-Za-z0-9_-]{43}/gu;
/**
 * F2-FIX17: a máscara vale em qualquer profundidade, em `Error.cause`, nos campos extras dos erros
 * (`ApiError.details`) e em instâncias de classe — não só em objeto simples até o 4º nível. Proteções:
 * ciclo (cada objeto é visto uma vez) e objeto gigante/profundo demais (passou do limite, o valor vira
 * texto JSON já mascarado — perde a estrutura, nunca vaza o token).
 */
const REDACT_MAX_DEPTH = 64;
const REDACT_MAX_NODES = 5000;

function redactText(text: string): string {
  return text.replace(QUOTE_LINK_TOKEN, "$1***");
}

/** Objetos que não são "dados" (DOM, eventos, binários, datas): seguem como estão. */
function isOpaque(value: object): boolean {
  return value instanceof Date || value instanceof RegExp || ArrayBuffer.isView(value) || value instanceof ArrayBuffer
    || (typeof Node !== "undefined" && value instanceof Node) || (typeof Event !== "undefined" && value instanceof Event)
    || (typeof Window !== "undefined" && value instanceof Window);
}

/**
 * F2-FIX19: `URL`, `Request` e `Response` guardam o endereço em getter do protótipo (sem chave própria
 * enumerável): a descida por chaves não via o token. Devolve o href/url para a máscara tratar como texto.
 */
function addressOf(value: object): string | undefined {
  if (typeof URL !== "undefined" && value instanceof URL) return value.href;
  if (typeof Request !== "undefined" && value instanceof Request) return value.url;
  if (typeof Response !== "undefined" && value instanceof Response) return value.url;
  return undefined;
}

function redact(root: unknown): unknown {
  const seen = new Map<object, unknown>();
  let nodes = 0;
  const flatten = (value: unknown): string => redactText(safeStr(value));

  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return redactText(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    if (isOpaque(value)) return value;
    // Endereço com token: vira o texto mascarado (perde o objeto, nunca vaza o token); sem token, segue.
    const address = addressOf(value);
    if (address !== undefined) {
      const masked = redactText(address);
      return masked === address ? value : masked;
    }
    nodes += 1;
    if (depth > REDACT_MAX_DEPTH || nodes > REDACT_MAX_NODES) return flatten(value);

    // A cópia nasce antes de descer: uma volta (ciclo) aponta para a cópia, nunca para o original.
    // Sem nenhuma mudança (e sem ciclo), o original segue (mesma referência).
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      seen.set(value, copy);
      value.forEach((item, index) => {
        copy[index] = walk(item, depth + 1);
      });
      if (copy.every((item, index) => item === value[index])) {
        seen.set(value, value);
        return value;
      }
      return copy;
    }

    // Erro (inclusive ApiError e outras subclasses) e instância de classe: cópia com o MESMO protótipo.
    // Em erro, message, stack e cause não são enumeráveis: entram à parte.
    const source = value as Record<string, unknown>;
    const copy = Object.create(Object.getPrototypeOf(value) as object | null) as Record<string, unknown>;
    seen.set(value, copy);
    const keys = new Set(Object.keys(source));
    if (value instanceof Error) for (const key of ["name", "message", "stack", "cause"]) if (Object.prototype.hasOwnProperty.call(value, key)) keys.add(key);
    let changed = false;
    for (const key of keys) {
      let before: unknown;
      try {
        before = source[key];
      } catch {
        before = undefined;
      }
      const after = walk(before, depth + 1);
      if (after !== before) changed = true;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      Object.defineProperty(copy, key, { value: after, writable: true, configurable: true, enumerable: descriptor?.enumerable ?? true });
    }
    if (!changed) {
      seen.set(value, value);
      return value;
    }
    return copy;
  };
  return walk(root, 0);
}

function record(level: LogLevel, scope: string, args: unknown[]) {
  const { message, data } = serialize(args);
  push({ ts: new Date().toISOString(), level, scope, message, data });
}

export function logError(scope: string, ...raw: unknown[]) {
  const args = raw.map((arg) => redact(arg));
  record("error", scope, args);
  console.error(fmt(scope), styles.error, ...args);
}

export function logWarn(scope: string, ...raw: unknown[]) {
  const args = raw.map((arg) => redact(arg));
  record("warn", scope, args);
  if (isDev) console.warn(fmt(scope), styles.warn, ...args);
}

export function logInfo(scope: string, ...raw: unknown[]) {
  const args = raw.map((arg) => redact(arg));
  record("info", scope, args);
  if (isDev) console.info(fmt(scope), styles.info, ...args);
}

export function logDebug(scope: string, ...raw: unknown[]) {
  record("debug", scope, raw.map((arg) => redact(arg)));
}

/** Read a snapshot of the log buffer (most recent last). */
export function getLogBuffer(): readonly LogEntry[] {
  return buffer.slice();
}

/** Subscribe to buffer updates. Returns an unsubscribe fn. */
export function subscribeLogs(fn: (entries: readonly LogEntry[]) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function clearLogBuffer(): void {
  buffer.length = 0;
  listeners.forEach((l) => l(buffer));
}

/** Serialize buffer as text (useful for clipboard / bug reports). */
export function exportLogs(): string {
  return buffer
    .map((e) => `[${e.ts}] ${e.level.toUpperCase()} ${e.scope} — ${e.message}${e.data ? ` :: ${safeStr(e.data)}` : ""}`)
    .join("\n");
}

/** Install global hooks for uncaught errors. */
const RECARGA_POS_DEPLOY = "dz23.chunk-reload";

/**
 * Um deploy troca os arquivos com hash no nome. Quem estava com a aba aberta
 * continua com o índice antigo e pede um arquivo que não existe mais: a tela
 * lazy simplesmente não carrega. Recarregar uma vez resolve, porque a segunda
 * carga já traz o índice novo.
 *
 * Uma vez só, guardado na sessão: se o erro persistir depois da recarga a causa
 * é outra e um laço de recargas esconderia o problema real.
 */
function ehModuloIndisponivel(motivo: unknown): boolean {
  const texto = motivo instanceof Error ? motivo.message : String(motivo ?? "");

  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(texto);
}

function recarregarUmaVez(): boolean {
  try {
    if (sessionStorage.getItem(RECARGA_POS_DEPLOY)) return false;
    sessionStorage.setItem(RECARGA_POS_DEPLOY, "1");
  } catch {
    return false;
  }
  window.location.reload();

  return true;
}

export function installGlobalErrorLogging() {
  if (typeof window === "undefined") return;
  window.addEventListener("error", (e) => {
    if (ehModuloIndisponivel(e.error ?? e.message) && recarregarUmaVez()) return;
    logError("window", e.message, e.error);
  });
  window.addEventListener("unhandledrejection", (e) => {
    if (ehModuloIndisponivel(e.reason) && recarregarUmaVez()) return;
    logError("promise", e.reason);
  });
}
