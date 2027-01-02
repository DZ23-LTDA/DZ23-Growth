/**
 * SEG-13: cifra dos rascunhos no navegador (AES-GCM do próprio navegador). O texto fechado leva a hora em claro, para o vencido sair sem
 * precisar da chave; a hora e a chave do storage entram na conferência, então um rascunho não serve no lugar de outro.
 */
export type DraftKey = CryptoKey;

interface Sealed {
  v: 2;
  at: number;
  iv: string;
  data: string;
}

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const boundTo = (storageKey: string, at: number) => new TextEncoder().encode(`${storageKey}|${at}`);

/** A chave não sai mais do navegador: nem o próprio programa consegue ler de volta. Fora de endereço seguro não há cifra: `null`. */
export async function importDraftKey(base64: string): Promise<DraftKey | null> {
  if (!globalThis.crypto?.subtle) return null;
  return globalThis.crypto.subtle.importKey("raw", fromBase64(base64), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealDraft(key: DraftKey, storageKey: string, at: number, text: string): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: boundTo(storageKey, at) }, key, new TextEncoder().encode(text));
  return JSON.stringify({ v: 2, at, iv: toBase64(iv), data: toBase64(new Uint8Array(data)) } satisfies Sealed);
}

function parse(sealed: string): Sealed | null {
  try {
    const value = JSON.parse(sealed) as Partial<Sealed> | null;
    return value?.v === 2 && typeof value.at === "number" && typeof value.iv === "string" && typeof value.data === "string" ? value as Sealed : null;
  } catch {
    return null;
  }
}

/** Quando foi guardado; `null` se não estiver cifrado. */
export const sealedAt = (sealed: string): number | null => parse(sealed)?.at ?? null;

export async function openSealed(key: DraftKey, storageKey: string, sealed: string): Promise<string> {
  const value = parse(sealed);
  if (!value) throw new Error("DRAFT_NOT_SEALED");
  const text = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(value.iv), additionalData: boundTo(storageKey, value.at) }, key, fromBase64(value.data),
  );
  return new TextDecoder().decode(text);
}
