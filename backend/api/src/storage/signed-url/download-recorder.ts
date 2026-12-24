/**
 * F7-FIX-SEG-2 (PEND-193): quais links diretos do armazenamento nasceram durante um trabalho. O despacho das IAs usa isto para trocar cada um,
 * na resposta que sai, por um link do DZ23 que confere a conexão a cada download. Fora do despacho ninguém anota nada: a tela recebe o link de sempre.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface SignedDownload { key: string; ttlSeconds: number; contentType?: string | undefined; contentDisposition?: string | undefined }

const current = new AsyncLocalStorage<Map<string, SignedDownload>>();

export async function recordDownloads<T>(work: (links: ReadonlyMap<string, SignedDownload>) => Promise<T>): Promise<T> {
  const links = new Map<string, SignedDownload>();
  return current.run(links, () => work(links));
}

export function noteDownload(url: string, { key, ttlSeconds, contentType, contentDisposition }: SignedDownload): void {
  current.getStore()?.set(url, { key, ttlSeconds, contentType, contentDisposition });
}
