/**
 * F7-C2 (REQ-F7-033): o que sai e o que entra na API v1. Sai SÓ o que está no esquema de resposta da rota (o mesmo que vira contrato): campo novo
 * da tela não aparece na API por acidente, e campo que a tela esconde deste perfil não vem no objeto de origem. O nome público é o da tela em
 * `snake_case`; dinheiro é sempre inteiro e termina em `_cents`.
 */
import { createHash } from 'node:crypto';

import type { z } from 'zod';

import { PublicApiError } from './errors.js';

export const snakeKey = (name: string): string => name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
export const camelKey = (name: string): string => name.replace(/_([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase());

/** Mapas cujas chaves são escolhidas pela pessoa (tamanho, cor): passam como estão. */
const FREE_MAPS = new Set(['attributes']);

function renamed(value: unknown, rename: (key: string) => string): unknown {
  if (Array.isArray(value)) return value.map((entry) => renamed(entry, rename));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).map(([key, entry]) => [rename(key), FREE_MAPS.has(key) ? entry : renamed(entry, rename)]));
}

/** Objeto da tela → resposta pública. Fora do esquema não sai; formato inesperado é erro nosso (500), nunca resposta torta. */
export function publicView<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(renamed(value, snakeKey));
  if (!result.success) throw new Error(`PUBLIC_API_RESPONSE_SHAPE: ${result.error.issues.map(({ path, code }) => `${path.join('.')}:${code}`).slice(0, 10).join(', ')}`);
  return result.data;
}

/** Corpo ou consulta pública → nomes da tela. */
export function screenInput(value: unknown): Record<string, unknown> {
  return renamed(value, camelKey) as Record<string, unknown>;
}

/* ---------------------------------------------------------------- Cursor */

const filtersHash = (route: string, filters: Record<string, unknown>): string => createHash('sha256')
  .update(JSON.stringify([route, Object.entries(filters).filter(([, value]) => value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))])).digest('base64url').slice(0, 16);

const encode = (page: number, limit: number, hash: string): string => Buffer.from(JSON.stringify([page, limit, hash])).toString('base64url');

/** Página pedida. O cursor só vale para a mesma rota, os mesmos filtros e o mesmo `limit`. */
export function pageOf(route: string, query: { limit: number; cursor?: string | undefined } & Record<string, unknown>): { page: number; limit: number; next: (total: number) => string | null } {
  const { cursor, limit, ...filters } = query;
  const hash = filtersHash(route, filters);
  let page = 1;
  if (cursor !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
      throw new PublicApiError('PUBLIC_API_CURSOR_INVALID');
    }
    if (!Array.isArray(parsed) || parsed.length !== 3 || !Number.isInteger(parsed[0]) || parsed[0] < 2 || parsed[0] > 100_000 || parsed[1] !== limit || parsed[2] !== hash) throw new PublicApiError('PUBLIC_API_CURSOR_INVALID');
    page = parsed[0] as number;
  }
  return { page, limit, next: (total) => (page * limit < total && page < 100_000 ? encode(page + 1, limit, hash) : null) };
}
