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

const VARIANTS = ['anyOf', 'oneOf', 'allOf'] as const;
export const variantsOf = (schema: Record<string, unknown>): unknown[] => VARIANTS.flatMap((name) => (Array.isArray(schema[name]) ? schema[name] as unknown[] : []));

/** Os campos que o esquema descreve pelo nome, somando as alternativas. Vazio = não descreve campo nenhum. */
export function fieldNamesOf(schema: unknown): string[] {
  if (!isRecord(schema)) return [];
  return [...new Set([...Object.keys(record(schema.properties)), ...variantsOf(schema).flatMap(fieldNamesOf)])];
}

/** Este campo aceita uma lista, direto nele? Campo que o esquema não explica conta como sim. */
export function fieldIsList(schema: unknown, name: string): boolean {
  if (!isRecord(schema)) return true;
  const own = record(schema.properties)[name];
  const found = [...(own === undefined ? [] : [own]), ...variantsOf(schema).filter((variant) => fieldNamesOf(variant).includes(name)).map((variant) => ({ nested: variant }))];
  return found.length === 0 || found.some((field) => (isRecord(field) && 'nested' in field ? fieldIsList(field.nested, name) : acceptsList(field)));
}

/** Cabe mais de um item aqui dentro? O que não dá para saber (esquema aberto ou por referência) conta como sim. */
export function acceptsList(schema: unknown): boolean {
  if (!isRecord(schema)) return schema !== false;
  if (schema.type === 'array' || schema.items !== undefined || schema.$ref !== undefined) return true;
  const variants = variantsOf(schema);
  // Campo aberto ao lado das alternativas também cabe lista (SEG2-5).
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) return true;
  if (variants.length > 0) return variants.some(acceptsList) || Object.values(record(schema.properties)).some(acceptsList);
  if (schema.type === undefined && schema.enum === undefined && schema.const === undefined && schema.properties === undefined) return true;
  return Object.values(record(schema.properties)).some(acceptsList);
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
