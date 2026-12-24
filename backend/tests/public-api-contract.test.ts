import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { publicApiV1RouteAccess } from '../api/src/access-control/route-inventory/f7-api-v1.js';
import { PUBLIC_API_V1_DELEGATED_ROUTES, PUBLIC_API_V1_SPECS } from '../api/src/public-api/v1/catalog.js';
import { CONTRACT_FILE, contractOf, contractText } from '../api/src/public-api/v1/contract.js';
import { PUBLIC_API_ERROR_CODES } from '../api/src/public-api/v1/errors.js';
import { pageOf, publicView, screenInput } from '../api/src/public-api/v1/serializers.js';
import { PUBLIC_SCOPES } from '../shared/src/public-scopes.js';

import type { PublicApiRouteSpec } from '../api/src/public-api/v1/spec.js';

/*
 * F7-C2 (REQ-F7-035): o contrato da v1 é gerado das declarações e preso ao arquivo gravado. Tirar ou mudar algo é `/api/v2`; só acréscimo
 * regrava `contract.v1.json` (`npx tsx api/src/public-api/v1/contract.ts`), e a revisão vê a diferença.
 */
type Node = Record<string, unknown>;
const stored = JSON.parse(readFileSync(CONTRACT_FILE, 'utf8')) as { routes: Record<string, { response: Node; body?: Node }> };

/** Todo objeto do esquema, com o caminho. */
function* fieldsOf(node: unknown, path = ''): Generator<{ path: string; name: string; schema: Node }> {
  if (Array.isArray(node)) { for (const [index, item] of node.entries()) yield* fieldsOf(item, `${path}[${index}]`); return; }
  if (typeof node !== 'object' || node === null) return;
  for (const [name, value] of Object.entries((node as Node).properties ?? {})) yield { path: `${path}.${name}`, name, schema: value as Node };
  for (const [name, value] of Object.entries(node)) yield* fieldsOf(value, `${path}.${name}`);
}

describe('F7-C2: contrato da API v1', () => {
  it('o contrato gerado é igual ao gravado', () => {
    expect(contractText()).toBe(readFileSync(CONTRACT_FILE, 'utf8').replace(/\r\n/gu, '\n'));
  });

  it('mudar um campo, uma regra, um escopo ou uma rota muda o contrato', () => {
    const [first, ...rest] = PUBLIC_API_V1_SPECS as [PublicApiRouteSpec, ...PublicApiRouteSpec[]];
    const now = JSON.stringify(contractOf(PUBLIC_API_V1_SPECS));
    const changed = (over: Partial<PublicApiRouteSpec>) => JSON.stringify(contractOf([{ ...first, ...over }, ...rest]));
    expect(changed({})).toBe(now);
    expect(changed({ item: (first.item as z.ZodObject).omit({ email: true }) })).not.toBe(now);
    expect(changed({ item: (first.item as z.ZodObject).extend({ name: z.string().nullable() }) })).not.toBe(now);
    expect(changed({ scope: 'sales:read' })).not.toBe(now);
    expect(changed({ query: z.strictObject({}) })).not.toBe(now);
    expect(JSON.stringify(contractOf(rest))).not.toBe(now);
  });

  it('dinheiro é sempre inteiro e termina em _cents; nome sempre em snake_case', () => {
    const money = /(?:^|_)(?:amount|price|cost|total|totals?_value|freight|discount)$/u;
    let cents = 0;
    for (const [route, contract] of Object.entries(stored.routes)) for (const part of [contract.response, contract.body]) for (const { path, name, schema } of fieldsOf(part)) {
      expect(name, `${route} ${path}`).toMatch(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u);
      const types = [schema, ...((schema.anyOf as Node[] | undefined) ?? [])].map(({ type }) => type).filter((type) => type !== undefined);
      if (name.endsWith('_cents')) {
        cents += 1;
        expect(types.filter((type) => type !== 'null'), `${route} ${path}`).toEqual(['integer']);
      } else if (types.some((type) => type === 'number')) throw new Error(`número quebrado em ${route} ${path}`);
      else if (types.includes('integer')) expect(name, `${route} ${path}`).not.toMatch(money);
    }
    expect(cents).toBeGreaterThan(40);
  });

  it('só orçamento e pedido se criam; nada confirma, cobra, paga, cancela, emite nem exclui', () => {
    expect(Object.keys(stored.routes).filter((route) => !route.startsWith('GET ')).sort()).toEqual([
      'PATCH /api/v1/contacts/:id', 'PATCH /api/v1/products/:id', 'PATCH /api/v1/sales/:id', 'POST /api/v1/contacts', 'POST /api/v1/products', 'POST /api/v1/sales',
    ]);
    const { properties } = stored.routes['POST /api/v1/sales']!.body as { properties: Record<string, Node> };
    expect(properties.kind).toMatchObject({ enum: ['orcamento', 'pedido'] });
    expect(Object.keys(properties)).not.toEqual(expect.arrayContaining(['status']));
  });

  it('nenhum campo interno aparece no contrato', () => {
    const names = new Set(Object.values(stored.routes).flatMap(({ response }) => [...fieldsOf(response)].map(({ name }) => name)));
    for (const internal of ['tenant_id', 'company_id', 'owner_id', 'created_by', 'updated_by', 'idempotency_key', 'secret', 'secret_masked', 'headers', 'average_unit_cost', 'provider_response', 'preview_hash', 'approved_discount_by', 'consent', 'marketing_consent']) {
      expect(names.has(internal), internal).toBe(false);
    }
  });

  it('toda rota está na lista fechada, com escopo de aplicativo que deixa a ação, e nenhuma aprova nem exclui', () => {
    expect(PUBLIC_API_V1_DELEGATED_ROUTES).toHaveLength(PUBLIC_API_V1_SPECS.length);
    for (const route of PUBLIC_API_V1_DELEGATED_ROUTES) {
      expect(route).toMatchObject({ resource: 'api', apiKey: true });
      if (route.scope === 'por-chamada') throw new Error('a API v1 não tem escopo por chamada');
      expect(PUBLIC_SCOPES[route.scope].oauth, route.url).toBe(true);
      expect(PUBLIC_SCOPES[route.scope].access.some(({ actions }) => actions.includes(route.action)), route.url).toBe(true);
    }
    expect(Object.keys(publicApiV1RouteAccess.routes).filter((route) => route.includes('/api/v1/')).sort()).toEqual(PUBLIC_API_V1_SPECS.map(({ method, url }) => `${method} ${url}`).sort());
    for (const spec of PUBLIC_API_V1_SPECS) expect(spec.method === 'GET', spec.url).toBe(spec.readScope === undefined);
    expect(PUBLIC_API_ERROR_CODES.every((code) => code.startsWith('PUBLIC_API_'))).toBe(true);
  });
});

describe('F7-C2: serialização e cursor', () => {
  const schema = z.object({ party_name: z.string(), total_cents: z.int(), lines: z.array(z.object({ id: z.string() })) });

  it('campo que não está no contrato nunca sai, em nenhum nível', () => {
    expect(publicView(schema, { partyName: 'Ana', totalCents: 10, segredo: 'x', lines: [{ id: '1', costCents: 5 }] })).toEqual({ party_name: 'Ana', total_cents: 10, lines: [{ id: '1' }] });
  });

  it('dinheiro quebrado ou campo que sumiu é defeito nosso: 500, nunca resposta torta', () => {
    for (const wrong of [{ partyName: 'Ana', totalCents: 10.5, lines: [] }, { totalCents: 10, lines: [] }]) {
      expect(() => publicView(schema, wrong)).toThrow('PUBLIC_API_RESPONSE_SHAPE');
    }
  });

  it('o corpo público vira o da tela, e atributo de variação não é renomeado', () => {
    expect(screenInput({ sale_price_cents: 5, variants: [{ attributes: { cor_do_fio: 'azul' }, cost_price_cents: 1 }] })).toEqual({ salePriceCents: 5, variants: [{ attributes: { cor_do_fio: 'azul' }, costPriceCents: 1 }] });
  });

  it('o cursor anda até o fim, é da rota e dos filtros em que nasceu, e adulterado é recusado', () => {
    const query = { limit: 2, q: 'ana' };
    const first = pageOf('/api/v1/contacts', query);
    expect(first).toMatchObject({ page: 1, limit: 2 });
    const cursor = first.next(5)!;
    const second = pageOf('/api/v1/contacts', { ...query, cursor });
    expect(second.page).toBe(2);
    const third = pageOf('/api/v1/contacts', { ...query, cursor: second.next(5)! });
    expect(third.page).toBe(3);
    expect(third.next(5)).toBeNull();
    for (const [url, over] of [['/api/v1/products', {}], ['/api/v1/contacts', { q: 'beto' }], ['/api/v1/contacts', { limit: 3 }], ['/api/v1/contacts', { cursor: 'lixo' }], ['/api/v1/contacts', { cursor: cursor.slice(0, -6) }]] as const) {
      expect(() => pageOf(url, { ...query, cursor, ...over }), JSON.stringify([url, over])).toThrow(expect.objectContaining({ code: 'PUBLIC_API_CURSOR_INVALID' }));
    }
  });
});
