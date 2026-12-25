import { z } from 'zod';

import { quoted } from '../../api/src/function-catalog/external-text-guard.js';
import { KEYED_ROUTES } from '../../api/src/function-catalog/keyed-routes.js';
import { settleBody } from '../../api/src/routes/finance/titles.schemas.js';
import { createPartyBodySchema } from '../../api/src/routes/parties/parties.schemas.js';
import { convertSalesDocumentBodySchema } from '../../api/src/routes/sales/sales.schemas.js';

import type { FunctionCard } from '../../api/src/function-catalog/types.js';

/*
 * F7-K4: fichas de AÇÃO sobre as rotas reais da tela, para as provas. Moram no teste de propósito: nenhuma está no catálogo, e nenhuma conexão as vê
 * enquanto a K4 não for revisada (R-F7-77).
 */
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- a entrada já passou pelo esquema da rota
const id = z.strictObject({ id: z.uuid() });
const base = { keywords: [], foreignText: false, countItems: 'um', directory: false, since: 1 } as const;
const body = { retry: { kind: 'chave', field: 'idempotencyKey' } } as const;
const reais = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;

export const CONVERTER: FunctionCard = {
  ...base, ...body, key: 'vendas.prova_converter', title: 'Transformar orçamento em venda', description: 'Prova.', route: 'POST /api/sales/documents/:id/convert', groups: ['vender_cobrar'], area: 'vendas', risk: 'alto',
  input: { params: id, body: convertSalesDocumentBodySchema }, preview: { kind: 'registro', route: 'GET /api/sales/documents/:id' },
  amountCents: (_input, before: Json) => before.totals.totalCents,
  describe: (_input, before: Json) => ({ summary: `Transformar o orçamento ${before.number} em venda de ${reais(before.totals.totalCents)}.`, amountCents: before.totals.totalCents, effects: ['A venda entra em Vendas e as parcelas em Contas a receber.'], reversible: true, undoNote: 'Cancele a venda.' }),
  outcome: { route: 'GET /api/sales/documents/:id', judge: (document: Json) => (document.status === 'convertido' ? 'aconteceu' : 'nao_aconteceu') },
};
export const BAIXAR: FunctionCard = {
  ...base, ...body, key: 'financeiro.prova_baixar', title: 'Dar baixa numa parcela', description: 'Prova.', route: 'POST /api/finance/installments/:id/settle', groups: ['financeiro'], area: 'financeiro', risk: 'alto',
  input: { params: id, body: settleBody }, preview: { kind: 'registro', route: 'GET /api/finance/installments/:id/amount-due', query: z.object({ payDate: z.string() }), input: (input: Json) => ({ params: input.params, query: { payDate: input.body.paidOn } }) },
  amountCents: (_input, before: Json) => before.amountDue.totalCents,
  describe: (input: Json, before: Json) => ({ summary: `Dar baixa de ${reais(before.amountDue.totalCents)} em ${input.body.paidOn}.`, amountCents: before.amountDue.totalCents, effects: ['A parcela fica paga e o valor entra na conta.'], reversible: true, undoNote: 'Estorne a baixa.' }),
};
export const CADASTRAR: FunctionCard = {
  ...base, ...body, key: 'cadastros.prova_criar', title: 'Cadastrar pessoa', description: 'Prova.', route: 'POST /api/parties', groups: ['cadastrar'], area: 'cadastros', risk: 'medio',
  input: { body: createPartyBodySchema }, preview: { kind: 'entrada' }, amountCents: 'sem_valor',
  // Um cadastro, embora `roles` seja lista: a ficha conta, em vez de dizer 'um'.
  countItems: () => 1, resultItems: () => 1, maxItems: 1,
  describe: (input: Json) => ({ summary: `Cadastrar ${quoted(input.body.name)}.`, effects: ['A pessoa aparece em Cadastros.'], reversible: true }),
};
const notaVale = (status: unknown) => (status === 'autorizada' ? 'aconteceu' : status === 'rejeitada' || status === 'denegada' || status === 'erro_envio' ? 'nao_aconteceu' : 'incerto');
/** A nota da venda. O `previewHash` da prévia da nota é do servidor: a IA nunca o manda. */
export const EMITIR: FunctionCard = {
  ...base, ...body, key: 'notas.prova_emitir', title: 'Emitir a nota da venda', description: 'Prova.', route: 'POST /api/sales/:saleId/fiscal-documents', groups: ['fiscal'], area: 'fiscal', risk: 'alto',
  input: { params: z.strictObject({ saleId: z.uuid() }), body: z.strictObject({ type: z.string(), previewHash: z.string(), idempotencyKey: z.string(), establishmentId: z.uuid().optional() }) },
  preview: { kind: 'rota', route: 'POST /api/sales/:saleId/fiscal-documents/preview', body: z.strictObject({ type: z.string() }), input: (input: Json) => ({ params: input.params, body: { type: input.body.type } }) },
  fromBefore: (_input, before: Json) => ({ previewHash: before.preview.previewHash }),
  amountCents: (_input, before: Json) => before.preview.preview.totals.documentCents,
  describe: (input: Json, before: Json) => ({ summary: `Emitir ${input.body.type} de ${reais(before.preview.preview.totals.documentCents)}.`, amountCents: before.preview.preview.totals.documentCents, effects: ['A nota vai para a SEFAZ.'], reversible: false, undoNote: 'Cancele dentro do prazo.' }),
  // Com mais de uma nota na venda não dá para saber qual é a deste pedido: continua incerto.
  outcome: { route: 'GET /api/sales/:saleId/fiscal-documents', answered: (answer: Json) => notaVale(answer.document.status), judge: ({ documents }: Json) => (documents.length === 1 ? notaVale(documents[0].status) : 'incerto') },
};
export const AVISAR: FunctionCard = {
  ...base, ...body, key: 'vendas.prova_avisar', title: 'Enviar a proposta por e-mail', description: 'Prova.', route: 'POST /api/sales/documents/:id/send-email', groups: ['mensagens'], area: 'vendas', risk: 'medio',
  input: { params: id, body: z.strictObject({ idempotencyKey: z.string(), message: z.string().optional(), to: z.string().optional() }) }, preview: { kind: 'registro', route: 'GET /api/sales/documents/:id' }, amountCents: 'sem_valor',
  recipients: (_input, before: Json) => [{ recordId: before.partyId, name: before.partyName ?? 'Cliente', channel: 'email' }],
  describe: (_input, before: Json) => ({ summary: `Enviar a proposta ${before.number}.`, effects: ['O cliente recebe um e-mail.'], reversible: false }),
};
/** Só terminam com a pessoa: mudança de acesso, dinheiro para fora e aprovação. */
export const PERFIL: FunctionCard = {
  ...base, key: 'empresa.prova_perfil', title: 'Criar perfil de acesso', description: 'Prova.', route: 'POST /api/access/profiles', groups: ['configuracoes'], area: 'empresa', risk: 'tela', exception: 'acesso', retry: { kind: 'unica' },
  countItems: () => 1, resultItems: () => 1, maxItems: 1,
  input: { body: z.strictObject({ name: z.string(), grants: z.array(z.unknown()), scopes: z.unknown() }) }, preview: { kind: 'entrada' }, amountCents: 'sem_valor',
  describe: (input: Json) => ({ summary: `Criar o perfil ${quoted(input.body.name)}.`, effects: ['O perfil pode ser dado a alguém.'], reversible: true }),
};
const semRegistro = (key: string, route: FunctionCard['route'], exception: 'dinheiro' | 'aprovacao'): FunctionCard => ({
  ...base, key, title: key, description: 'Prova.', route, groups: ['financeiro'], area: 'financeiro', risk: 'tela', exception, retry: { kind: 'unica' }, input: { params: id }, noBody: true, preview: { kind: 'entrada' }, amountCents: 'sem_valor',
  describe: () => ({ summary: 'Prova de ação só com a pessoa.', effects: [], reversible: false }),
});
export const PAGAR = semRegistro('financeiro.prova_pagar', 'POST /api/finance/payment-batches/:id/send', 'dinheiro');
export const APROVAR = semRegistro('financeiro.prova_aprovar', 'POST /api/finance/payment-batches/:id/approve', 'aprovacao');

export const FICHAS: ReadonlyMap<string, FunctionCard> = new Map([CONVERTER, BAIXAR, CADASTRAR, EMITIR, AVISAR, PERFIL, PAGAR, APROVAR].map((card) => [card.key, card]));
/** A prova da chave de cada rota está na própria integração: a operação repetida deixa um registro só. */
export const COM_CHAVE: Readonly<Record<string, string>> = { ...KEYED_ROUTES, ...Object.fromEntries([CONVERTER, BAIXAR, EMITIR, AVISAR].map(({ route }) => [route, 'idempotencyKey'])) };
export const GRUPOS = [...new Set([...FICHAS.values()].flatMap(({ groups, area }) => groups.map((group) => `${group}.${area}`)))].sort();