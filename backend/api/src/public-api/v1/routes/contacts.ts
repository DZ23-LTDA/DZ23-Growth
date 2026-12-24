/** F7-C2: contatos da API v1 = clientes do DZ23. Fornecedor e transportadora ficam de fora: o escopo `contacts:*` só alcança `customers`. */
import { z } from 'zod';

import { FOREIGN_TAX_ID_ABSENCE_REASONS } from '../../../../../shared/src/pais-bacen.js';
import { PARTY_ADDRESS_KINDS, PARTY_KINDS, TAXPAYER_INDICATORS } from '../../../parties/index.js';
import { createPartyRecord, handleGetParty, handleListParties, handleUpdateParty, partiesAccessFirst } from '../../../routes/parties/parties.handlers.js';
import { screenInput } from '../serializers.js';
import { cents, date, flag, pageQuery, positiveCents, uuid } from '../spec.js';
import { asMissing, idOf, onScreen, paged } from './route.js';

import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Call, V1Routes } from './route.js';

const text = z.string().nullable().default(null);
const contact = z.object({
  id: z.string(),
  kind: z.enum(PARTY_KINDS),
  name: z.string(),
  trade_name: text,
  document: z.object({ kind: z.string(), value: z.string(), masked: z.boolean().default(false).describe('CPF mascarado: a pessoa responsável pela credencial não pode vê-lo inteiro.') }).nullable().default(null),
  taxpayer_indicator: z.string(),
  state_registration: text, state_registration_uf: text, municipal_registration: text, foreign_tax_id: text, foreign_tax_id_absence_reason: text,
  email: text, phone: text, mobile: text, birth_date: text,
  tags: z.array(z.string()),
  addresses: z.array(z.object({
    id: z.string(), kind: z.enum(PARTY_ADDRESS_KINDS), postal_code: text, street: text, number: text, complement: text, district: text, city: text, city_ibge: text, state: text, country: text, country_bacen: text,
  })),
  contacts: z.array(z.object({ id: z.string(), name: z.string(), role: text, email: text, phone: text, is_billing: z.boolean().default(false) })),
  credit_limit_cents: cents.nullable().default(null),
  payment_terms_days: z.number().int().nullable().default(null),
  default_price_list_id: text, default_salesperson_id: text,
  active: z.boolean(),
  created_at: z.string(), updated_at: z.string(),
});

const short = (max: number) => z.string().max(max);
const address = z.strictObject({
  id: uuid.optional(), kind: z.enum(PARTY_ADDRESS_KINDS), postal_code: short(20).optional(), street: short(200).optional(), number: short(30).optional(), complement: short(200).optional(),
  district: short(120).optional(), city: short(120).optional(), city_ibge: short(7).optional(), state: short(60).optional(), country: short(2).optional(), country_bacen: short(4).optional(),
});
const person = z.strictObject({ id: uuid.optional(), name: short(200), role: short(120).optional(), email: z.email().max(320).optional(), phone: short(40).optional(), is_billing: z.boolean().optional() });
const fields = {
  document: short(40), trade_name: short(300), state_registration: short(30), state_registration_uf: short(2), municipal_registration: short(30), foreign_tax_id: short(40),
  foreign_tax_id_absence_reason: z.enum(FOREIGN_TAX_ID_ABSENCE_REASONS), email: z.email().max(320), phone: short(40), mobile: short(40), birth_date: date, credit_limit_cents: positiveCents,
  payment_terms_days: z.int().min(0).max(3650), default_price_list_id: uuid, default_salesperson_id: uuid,
};
const lists = { tags: z.array(short(60)).max(50).optional(), addresses: z.array(address).max(20).optional(), contacts: z.array(person).max(50).optional(), active: z.boolean().optional(), taxpayer_indicator: z.enum(TAXPAYER_INDICATORS).optional() };
const createBody = z.strictObject({ kind: z.enum(PARTY_KINDS), name: z.string().trim().min(1).max(300), ...z.object(fields).partial().shape, ...lists });
const updateBody = z.strictObject({
  kind: z.enum(PARTY_KINDS).optional(), name: z.string().trim().min(1).max(300).optional(),
  document: fields.document.nullish(), trade_name: fields.trade_name.nullish(), state_registration: fields.state_registration.nullish(), state_registration_uf: fields.state_registration_uf.nullish(),
  municipal_registration: fields.municipal_registration.nullish(), foreign_tax_id: fields.foreign_tax_id.nullish(), foreign_tax_id_absence_reason: fields.foreign_tax_id_absence_reason.nullish(),
  email: fields.email.nullish(), phone: fields.phone.nullish(), mobile: fields.mobile.nullish(), birth_date: fields.birth_date.nullish(), credit_limit_cents: fields.credit_limit_cents.nullish(),
  payment_terms_days: fields.payment_terms_days.nullish(), default_price_list_id: fields.default_price_list_id.nullish(), default_salesperson_id: fields.default_salesperson_id.nullish(), ...lists,
});

const tag = 'Contatos';
export const CONTACT_SPECS = {
  list: { method: 'GET', url: '/api/v1/contacts', scope: 'contacts:read', action: 'view', tag, summary: 'Lista os clientes', query: pageQuery({ q: short(200).optional(), tag: short(60).optional(), active: flag.optional() }), item: contact, shape: 'pagina' },
  get: { method: 'GET', url: '/api/v1/contacts/:id', scope: 'contacts:read', action: 'view', tag, summary: 'Um cliente', item: contact, shape: 'registro' },
  create: { method: 'POST', url: '/api/v1/contacts', scope: 'contacts:write', readScope: 'contacts:read', action: 'create', tag, summary: 'Cadastra um cliente', body: createBody, item: contact, shape: 'registro' },
  update: { method: 'PATCH', url: '/api/v1/contacts/:id', scope: 'contacts:write', readScope: 'contacts:read', action: 'edit', tag, summary: 'Altera um cliente', description: 'Campo ausente fica como está; null limpa; addresses, contacts e tags substituem a lista inteira.', body: updateBody, item: contact, shape: 'registro' },
} as const satisfies Record<string, PublicApiRouteSpec>;

export const contactRoutes: V1Routes = ({ contacts }) => {
  const read = ({ request }: V1Call) => asMissing(() => onScreen(request, { params: { id: idOf(request) } }, (screen) => handleGetParty(screen, contacts)));
  return [
    { spec: CONTACT_SPECS.list, guard: partiesAccessFirst('view'), read: ({ request, query, page }) => onScreen(request, { query: { ...screenInput(query), role: 'customer', ...paged(page) } }, (screen) => handleListParties(screen, contacts)) },
    { spec: CONTACT_SPECS.get, guard: partiesAccessFirst('view'), read },
    {
      spec: CONTACT_SPECS.create, guard: partiesAccessFirst('create'), read,
      write: async ({ request, body, serviceKey }) => (await onScreen(request, { body: { ...screenInput(body), roles: ['customer'], idempotencyKey: serviceKey } }, (screen) => createPartyRecord(screen, contacts))).id,
    },
    {
      spec: CONTACT_SPECS.update, guard: partiesAccessFirst('edit'), read,
      write: async (call) => {
        const id = idOf(call.request);
        await read(call);
        await onScreen(call.request, { params: { id }, body: screenInput(call.body) }, (screen) => handleUpdateParty(screen, contacts));
        return id;
      },
    },
  ];
};
