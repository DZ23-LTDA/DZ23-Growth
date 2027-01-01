/**
 * Identificador do pedido de renovação do acesso, dividido entre as abas e as páginas que se seguem.
 *
 * A página pode sair, ou a rede falhar, antes de o navegador receber o cookie novo. A próxima página manda o MESMO
 * identificador e o servidor repete a mesma resposta por alguns segundos, sem criar outra renovação. É um segredo
 * sorteado aqui e nunca vai no cookie: quem copiou só o cookie não consegue repetir o pedido.
 */
const KEY = "dz23.auth.refresh-attempt";

/** Mesma duração da janela do servidor: uma resposta atrasada pode regravar o cookie anterior logo depois da troca. */
const REUSE_AFTER_ANSWER_MS = 10_000;

interface Attempt {
  id: string;
  /** Quando a resposta chegou; sem isto, o pedido ainda está sem resposta. */
  answeredAt?: number;
}

let memory: Attempt | null = null;

function read(): Attempt | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return null;
    const stored = JSON.parse(raw) as Partial<Attempt> | null;
    if (typeof stored?.id !== "string" || !/^[0-9a-f]{48}$/u.test(stored.id)) return null;
    return { id: stored.id, ...(typeof stored.answeredAt === "number" ? { answeredAt: stored.answeredAt } : {}) };
  } catch {
    // Sem armazenamento (bloqueado) ou valor estragado: vale só o desta página.
    return memory;
  }
}

function write(attempt: Attempt): void {
  memory = attempt;
  try {
    localStorage.setItem(KEY, JSON.stringify(attempt));
  } catch {
    // Continua valendo nesta página.
  }
}

export function currentRefreshAttempt(): string {
  const stored = read();
  const answeredAgo = stored?.answeredAt === undefined ? 0 : Date.now() - stored.answeredAt;
  if (stored && answeredAgo >= 0 && answeredAgo <= REUSE_AFTER_ANSWER_MS) return stored.id;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  write({ id });
  return id;
}

/** A resposta chegou (aceita ou recusada): passado o prazo, o próximo pedido é outro. */
export function refreshAttemptAnswered(id: string): void {
  const stored = read();
  if (stored?.id === id && stored.answeredAt === undefined) write({ id, answeredAt: Date.now() });
}
