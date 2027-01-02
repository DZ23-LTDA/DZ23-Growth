import { scopeKeyOf, type PosDb } from "./idb";
import type { QueuedSale } from "./offline-queue";

/**
 * F5-D6 (ADR-0008 §2.7, §2.9): o aparelho do PDV.
 *   - `deviceId`: UUID gerado SEMPRE no primeiro uso (também com a venda offline desligada: a venda online da D7 usa a mesma chave
 *     derivada) e guardado em `estado`; sobrevive ao "sair";
 *   - turno guardado por empresa (terminal, turno, abertura, operador) enquanto há internet — sem ele não há venda offline;
 *   - "sair": apaga `catalogo` e `estado` (menos o `deviceId`), tira as vendas aceitas e MANTÉM a fila com venda não aceita, com o
 *     aviso "Há N vendas sem enviar neste aparelho";
 *   - conexão: "sem internet" quando um envio falha por rede/tempo (8 s) ou `navigator.onLine` é falso; volta quando o heartbeat
 *     responde. Não existe interruptor manual.
 */
const DEVICE_KEY = "deviceId";
const shiftKey = (scope: { tenantId: string; companyId: string }) => `${scopeKeyOf(scope)}:turno`;
const registeredKey = (scope: { tenantId: string; companyId: string }) => `${scopeKeyOf(scope)}:registro`;
const seenKey = (scope: { tenantId: string; companyId: string }) => `${scopeKeyOf(scope)}:relogio`;
const settingsKey = (scope: { tenantId: string; companyId: string }) => `${scopeKeyOf(scope)}:config`;

export interface ShiftContext {
  terminalId: string;
  shiftId: string;
  openedAt: string;
  operatorUserId: string;
  operatorName: string;
}

function newUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function ensureDeviceId(db: PosDb): Promise<string> {
  const stored = await db.get<{ key: string; value: string }>("estado", DEVICE_KEY);
  if (stored?.value) return stored.value;
  const value = newUuid();
  await db.put("estado", { key: DEVICE_KEY, value });
  return value;
}

export async function saveShiftContext(db: PosDb, scope: { tenantId: string; companyId: string }, context: ShiftContext): Promise<void> {
  await db.put("estado", { key: shiftKey(scope), value: context });
}

export async function readShiftContext(db: PosDb, scope: { tenantId: string; companyId: string }): Promise<ShiftContext | null> {
  return (await db.get<{ key: string; value: ShiftContext }>("estado", shiftKey(scope)))?.value ?? null;
}

/** SEG-13: até onde o aparelho vende sem internet, como o servidor respondeu no último sinal. */
export interface OfflineRules {
  /** Quanto a fila pode somar, em centavos. */
  queueMaxCents?: number;
  /** Até quando vende (`null` = a assinatura não tem fim marcado). */
  sellUntil?: string | null;
  /** O instante do sinal no servidor e no aparelho: dá a hora certa mesmo com o relógio do aparelho errado, e mostra se ele voltou. */
  serverAt?: string;
  deviceAt?: string;
}

/** A chave da venda offline da empresa, como o último heartbeat respondeu (`null` = ainda não se sabe). */
export async function saveOfflineEnabled(db: PosDb, scope: { tenantId: string; companyId: string }, enabled: boolean, rules: OfflineRules = {}): Promise<void> {
  await db.put("estado", { key: settingsKey(scope), value: { ...rules, offlineSalesEnabled: enabled } });
  // O sinal dá a hora certa: o que o aparelho tinha visto antes dele não conta mais.
  await db.delete("estado", seenKey(scope));
}

/** A hora mais adiantada que este aparelho mostrou desde o último sinal: voltar o relógio não a apaga. */
export async function latestSeen(db: PosDb, scope: { tenantId: string; companyId: string }, now: Date): Promise<number> {
  const stored = (await db.get<{ key: string; value: number }>("estado", seenKey(scope)))?.value ?? Number.NEGATIVE_INFINITY;
  if (now.getTime() > stored) await db.put("estado", { key: seenKey(scope), value: now.getTime() });
  return Math.max(stored, now.getTime());
}

const readSettings = async (db: PosDb, scope: { tenantId: string; companyId: string }) =>
  (await db.get<{ key: string; value: OfflineRules & { offlineSalesEnabled: boolean } }>("estado", settingsKey(scope)))?.value;

export async function readOfflineEnabled(db: PosDb, scope: { tenantId: string; companyId: string }): Promise<boolean | null> {
  return (await readSettings(db, scope))?.offlineSalesEnabled ?? null;
}

export async function readOfflineRules(db: PosDb, scope: { tenantId: string; companyId: string }): Promise<OfflineRules> {
  return await readSettings(db, scope) ?? {};
}

/** Terminal em que o servidor já conhece este aparelho (`null` = ainda não se sabe). Some no "sair", com o resto do estado. */
export async function saveRegisteredTerminal(db: PosDb, scope: { tenantId: string; companyId: string }, terminalId: string): Promise<void> {
  await db.put("estado", { key: registeredKey(scope), value: terminalId });
}

export async function readRegisteredTerminal(db: PosDb, scope: { tenantId: string; companyId: string }): Promise<string | null> {
  return (await db.get<{ key: string; value: string }>("estado", registeredKey(scope)))?.value ?? null;
}

export function unsentWarning(count: number): string | null {
  if (count === 0) return null;
  return count === 1
    ? "Há 1 venda sem enviar neste aparelho; ela fica aqui até alguém da empresa entrar e enviar."
    : `Há ${count} vendas sem enviar neste aparelho; elas ficam aqui até alguém da empresa entrar e enviar.`;
}

/** "Sair": catálogo e estado apagados (menos o `deviceId`); fila mantida com o que não foi aceito. */
export async function logoutCleanup(db: PosDb): Promise<{ unsent: number; warning: string | null }> {
  const deviceId = await db.get<{ key: string; value: string }>("estado", DEVICE_KEY);
  await db.clear("catalogo");
  await db.clear("estado");
  if (deviceId) await db.put("estado", deviceId);
  const queue = await db.all<QueuedSale>("fila");
  for (const item of queue.filter((entry) => entry.state === "aceita")) await db.delete("fila", item.id);
  const unsent = queue.filter((entry) => entry.state !== "aceita").length;
  return { unsent, warning: unsentWarning(unsent) };
}

/** Estado da conexão do PDV (detectado; sem interruptor manual). */
export const connection = (() => {
  let down = false;
  const listeners = new Set<() => void>();
  const isOffline = (): boolean => down || (globalThis.navigator as Navigator | undefined)?.onLine === false;
  /** Quem escuta só é avisado quando o estado muda de verdade. */
  const set = (next: boolean): void => {
    const before = isOffline();
    down = next;
    if (isOffline() !== before) for (const listener of listeners) listener();
  };
  return {
    isOffline,
    /** Um envio falhou por rede ou tempo esgotado. */
    markDown(): void {
      set(true);
    },
    /** O heartbeat (ou um envio) respondeu. */
    markUp(): void {
      set(false);
    },
    /** J2-D16: a tela escuta aqui; antes, a queda vista pelo envio da fila não avisava ninguém. */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    reset(): void {
      down = false;
    },
  };
})();
