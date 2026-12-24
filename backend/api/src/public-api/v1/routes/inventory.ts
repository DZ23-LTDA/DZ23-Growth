/** F7-C2: saldo de estoque da API v1, só leitura, com os depósitos, o custo e a contagem cega da tela. */
import { z } from 'zod';

import { inventoryAccessFirst } from '../../../plugins/inventory-route-access.js';
import { screenInput } from '../serializers.js';
import { cents, flag, pageQuery, uuid } from '../spec.js';
import { onScreen, paged } from './route.js';

import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Routes } from './route.js';

const text = z.string().nullable().default(null);
/** Milésimos da unidade do produto: 1500 = 1,5. */
const milli = z.number().int().optional().describe('Milésimos: 1500 = 1,5. Não vem durante contagem cega.');
const balance = z.object({
  location_id: z.string(), location_code: text, business_unit_id: text, product_id: z.string(), product_name: text, lot_id: text, lot_code: text, expires_on: text,
  on_hand_milli: milli, reserved_milli: milli, blocked_milli: milli, available_milli: milli, company_qty_milli: milli, below_minimum: z.boolean().optional(),
  stock_value_cents: cents.nullable().optional().describe('Valor do produto na empresa inteira. Só para quem pode ver custo.'), cost_unknown: z.boolean().optional(),
  blind_count: z.boolean().default(false),
});

export const INVENTORY_SPECS = {
  balances: {
    method: 'GET', url: '/api/v1/inventory/balances', scope: 'inventory:read', action: 'view', tag: 'Estoque', summary: 'Saldo por depósito, produto e lote',
    query: pageQuery({ location_id: uuid.optional(), business_unit_id: uuid.optional(), product_id: uuid.optional(), lot_id: uuid.optional(), below_minimum: flag.optional() }), item: balance, shape: 'pagina',
  },
} as const satisfies Record<string, PublicApiRouteSpec>;

export const inventoryRoutes: V1Routes = ({ inventory }) => [{
  spec: INVENTORY_SPECS.balances, guard: inventoryAccessFirst('view'),
  read: ({ request, query, page }) => onScreen(request, { query: { ...screenInput(query), ...paged(page) } }, inventory.balances),
}];
