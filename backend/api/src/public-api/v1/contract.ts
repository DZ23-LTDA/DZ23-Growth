/**
 * F7-C2 (REQ-F7-035): o contrato da v1, gerado das declarações das rotas. `contract.v1.json` é a versão gravada e `public-api-contract.test.ts`
 * falha se as duas diferirem. Dentro da v1 só se acrescenta; tirar ou mudar vira `/api/v2`.
 *
 * Para gravar de novo depois de ACRESCENTAR algo (em `backend/`): `npx tsx api/src/public-api/v1/contract.ts`.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { PUBLIC_API_V1_SPECS } from './catalog.js';
import { PUBLIC_API_ERROR_CODES, publicApiErrorStatus } from './errors.js';
import { PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX, errorBody, responseOf } from './spec.js';

import type { PublicApiRouteSpec } from './spec.js';

export const CONTRACT_FILE = new URL('./contract.v1.json', import.meta.url);

const schema = (value: z.ZodType, io: 'input' | 'output'): unknown => {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(value, { io });
  return rest;
};

export function contractOf(specs: readonly PublicApiRouteSpec[]): Record<string, unknown> {
  return {
    version: 'v1',
    base_path: '/api/v1',
    rules: {
      authentication: 'Authorization: Bearer <chave de API ou token de aplicativo>',
      money: 'centavos inteiros, em campos terminados em _cents',
      pagination: {
        limit_default: PAGE_LIMIT_DEFAULT, limit_max: PAGE_LIMIT_MAX, cursor: 'next_cursor; null = fim',
        // As listas são as das telas, por posição: não há retrato fixo entre uma página e a seguinte.
        consistency: 'registro criado, alterado ou apagado entre duas páginas pode aparecer duas vezes ou não aparecer; descarte ids repetidos e, para ter todos, leia de novo desde a primeira página',
      },
      writes: 'Idempotency-Key obrigatória; repetição devolve Idempotency-Replayed: true',
    },
    errors: { body: schema(errorBody, 'output'), codes: Object.fromEntries([...PUBLIC_API_ERROR_CODES].sort().map((code) => [code, publicApiErrorStatus(code)])) },
    routes: Object.fromEntries(specs.map((spec) => [`${spec.method} ${spec.url}`, {
      summary: spec.summary, ...(spec.description ? { description: spec.description } : {}), scopes: [spec.scope, ...(spec.readScope ? [spec.readScope] : [])], action: spec.action, status: spec.method === 'POST' ? 201 : 200,
      ...(spec.query ? { query: schema(spec.query, 'input') } : {}), ...(spec.body ? { body: schema(spec.body, 'input') } : {}), response: schema(responseOf(spec), 'output'),
    }])),
  };
}

export const contractText = (): string => `${JSON.stringify(contractOf(PUBLIC_API_V1_SPECS), null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(CONTRACT_FILE, contractText());
