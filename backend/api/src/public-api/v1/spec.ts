/**
 * F7-C2 (REQ-F7-035): o que é uma rota da API v1. A declaração é a única fonte: dela saem o registro da rota, a lista fechada das rotas que
 * aceitam credencial (`DELEGATED_ROUTES`), a página por cursor e o contrato gerado (`contract.v1.json`), preso por teste.
 *
 * Mudança na v1 só acrescenta: tirar ou mudar campo, rota, erro ou regra vira `/api/v2`.
 */
import { z } from 'zod';

import type { PublicScope } from '../../../../shared/src/public-scopes.js';
import type { DelegatedAction, DelegatedRoute } from '../../plugins/delegated-auth.js';

export interface PublicApiRouteSpec {
  method: 'GET' | 'POST' | 'PATCH';
  url: `/api/v1/${string}`;
  scope: PublicScope;
  action: DelegatedAction;
  /** Toda escrita devolve o registro lido de novo: exige também o escopo de leitura do assunto. */
  readScope?: PublicScope;
  tag: string;
  summary: string;
  description?: string;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Um registro (`data`) ou uma linha da página (`data[]`). */
  item: z.ZodType;
  /** Lista por cursor, lista inteira, um registro, ou um registro cujas linhas vêm por cursor (relatório). */
  shape: 'pagina' | 'lista' | 'registro' | 'registro_paginado';
}

export const PAGE_LIMIT_MAX = 100;
export const PAGE_LIMIT_DEFAULT = 50;

export const uuid = z.uuid('Use um id no formato UUID.');
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
/** Dinheiro: sempre centavos inteiros. */
export const cents = z.int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
export const positiveCents = z.int('Use centavos inteiros.').min(0).max(99_999_999_999_999);
export const flag = z.enum(['true', 'false']);

/** Consulta de uma lista paginada: os filtros da rota mais `limit` e `cursor`. */
export const pageQuery = <T extends z.ZodRawShape>(filters: T) => z.strictObject({
  ...filters,
  limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
  cursor: z.string().min(1).max(400).optional(),
});

export function responseOf(spec: Pick<PublicApiRouteSpec, 'item' | 'shape'>): z.ZodType {
  if (spec.shape === 'registro') return z.strictObject({ data: spec.item });
  if (spec.shape === 'registro_paginado') return z.strictObject({ data: spec.item, next_cursor: z.string().nullable() });
  if (spec.shape === 'lista') return z.strictObject({ data: z.array(spec.item) });
  return z.strictObject({ data: z.array(spec.item), next_cursor: z.string().nullable() });
}

export const errorBody = z.strictObject({ code: z.string(), message: z.string(), request_id: z.string() });

/** As linhas da lista fechada de `delegated-auth.ts`. */
export function delegatedRoutesOf(specs: readonly PublicApiRouteSpec[]): DelegatedRoute[] {
  return specs.map(({ method, url, scope, action }) => ({ method, url, resource: 'api', scope, action, apiKey: true }));
}
