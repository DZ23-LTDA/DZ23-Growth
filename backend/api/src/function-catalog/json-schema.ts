/**
 * F7-K1: os campos da ficha em JSON Schema, para o MCP e para a API.
 *
 * Usa a mesma conversão do contrato da API (`plugins/openapi-request-body.ts`): é assim que dá para provar que o corpo da ficha é o
 * que a rota da tela confere.
 */
import { z } from 'zod';

import type { FunctionCard, OpenApiSource } from './types.js';

export type JsonSchema = Record<string, unknown> & { properties?: Record<string, unknown> };
export interface CardJsonSchema { params?: JsonSchema; query?: JsonSchema; body?: JsonSchema }

export function toContractSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _dialect, ...body } = z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0', unrepresentable: 'any' });
  return body as JsonSchema;
}

export function cardJsonSchema(card: Pick<FunctionCard, 'input'>): CardJsonSchema {
  const { params, query, body } = card.input;
  return {
    ...(params ? { params: toContractSchema(params) } : {}),
    ...(query ? { query: toContractSchema(query) } : {}),
    ...(body ? { body: toContractSchema(body) } : {}),
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** A operação da rota (`GET /api/x/:id`) no OpenAPI (`/api/x/{id}`). */
export function operationOf(openapi: OpenApiSource, route: string): Record<string, unknown> | undefined {
  const [method = '', path = ''] = route.split(' ');
  const operation = record(openapi.paths?.[path.replace(/:(\w+)/gu, '{$1}')])[method.toLowerCase()];
  return isRecord(operation) ? operation : undefined;
}

export function jsonContentSchema(holder: unknown): Record<string, unknown> | undefined {
  const schema = record(record(record(holder).content)['application/json']).schema;
  return isRecord(schema) ? schema : undefined;
}

export function requestBodySchema(operation: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return jsonContentSchema(operation?.requestBody);
}

/** Texto igual para esquemas iguais: a ordem das chaves e a da lista de obrigatórios não contam. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value));
}

function sorted(value: unknown, field?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => sorted(item));
    return field === 'required' ? [...items].sort() : items;
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key], key)]));
}
