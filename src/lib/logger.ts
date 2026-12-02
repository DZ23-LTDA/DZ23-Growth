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
const REDACT_DEPTH = 4;

function redactText(text: string): string {
  return text.replace(QUOTE_LINK_TOKEN, "$1***");
}

function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (value instanceof Error) {
    const message = redactText(value.message);
    const stack = typeof value.stack === "string" ? redactText(value.stack) : value.stack;
    if (message === value.message && stack === value.stack) return value;
    const copy = new Error(message);
    copy.name = value.name;
    copy.stack = stack;
    return copy;
  }
  if (depth >= REDACT_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const mapped = value.map((item) => redact(item, depth + 1));
    return mapped.some((item, index) => item !== value[index]) ? mapped : value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const mapped = entries.map(([key, item]) => [key, redact(item, depth + 1)] as const);
  return mapped.some(([, item], index) => item !== entries[index]![1]) ? Object.fromEntries(mapped) : value;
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
