import { vi } from 'vitest';
import { z } from 'zod';

import { quoted } from '../../api/src/function-catalog/external-text-guard.js';
import { KEYED_ROUTES } from '../../api/src/function-catalog/keyed-routes.js';
import { settleBody } from '../../api/src/routes/finance/titles.schemas.js';
import { createPartyBodySchema } from '../../api/src/routes/parties/parties.schemas.js';
import { convertSalesDocumentBodySchema } from '../../api/src/routes/sales/sales.schemas.js';

import type { FastifyInstance, InjectOptions } from 'fastify';
import type { MockInstance } from 'vitest';
import type { ActionField, FunctionCard } from '../../api/src/function-catalog/types.js';

/*
 * F7-K4: fichas de AÇÃO sobre as rotas reais da tela, para as provas. Moram no teste de propósito: nenhuma está no catálogo, e nenhuma conexão as vê
 * enquanto a K4 não for revisada (R-F7-77).
 */
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- a entrada já passou pelo esquema da rota
const id = z.strictObject({ id: z.uuid() });
const base = { keywords: [], foreignText: false, countItems: 'um', directory: false, since: 1, version: 1 } as const;
const body = { retry: { kind: 'chave', field: 'idempotencyKey' } } as const;
/** A rota grava tudo numa transação só; a prova de cada uma está em `f7-fix-k4b.integration.test.ts`. */
const umaVez = { writesOnce: true } as const;
const reais = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;
const SERVIDOR = 'servidor';
const como = (as: ActionField['as']) => (label: string, more: Partial<ActionField> = {}): ActionField => ({ label, as, ...more });
const [texto, data, simNao, centavos, quantidade, registro, estrutura] = (['texto', 'data', 'sim_nao', 'centavos', 'quantidade', 'registro', 'estrutura'] as const).map(como) as [ReturnType<typeof como>, ReturnType<typeof como>, ReturnType<typeof como>, ReturnType<typeof como>, ReturnType<typeof como>, ReturnType<typeof como>, ReturnType<typeof como>];
const venda = (input: Json) => [{ table: 'sales_documents' as const, id: input.params.id as string }];

/** O que a baixa grava: o que veio, e a conta da tela para o que não veio. Pagando só uma parte, os encargos mudam e a prévia não diz quanto. */
const valorDaBaixa = ({ body: sent }: Json, { amountDue: due }: Json): number | undefined => {
  const charges = ['fineCents', 'interestCents', 'discountCents'] as const;
  if (sent.principalCents !== undefined && sent.principalCents !== due.principalCents && charges.some((name) => sent[name] === undefined && due[name] !== 0)) return undefined;
  const [fine, interest, discount] = charges.map((name) => sent[name] ?? due[name]) as [number, number, number];
  return (sent.principalCents ?? due.principalCents) + fine + interest - discount;
};

export const CONVERTER: FunctionCard = {
  ...base, ...body, ...umaVez, key: 'vendas.prova_converter', title: 'Transformar orçamento em venda', description: 'Prova.', route: 'POST /api/sales/documents/:id/convert', groups: ['vender_cobrar'], area: 'vendas', risk: 'alto',
  input: { params: id, body: convertSalesDocumentBodySchema }, preview: { kind: 'registro', route: 'GET /api/sales/documents/:id' },
  // Um orçamento por vez, embora `installments` seja lista.
  countItems: () => 1, resultItems: () => 1, maxItems: 1, records: venda,
  fields: {
    to: texto('Transformar em'), idempotencyKey: SERVIDOR, version: SERVIDOR, issueDate: data('Data da venda'), overrideCreditLimit: simNao('Passar do limite de crédito'),
    'installments[].number': quantidade('Número da parcela', { outsideAmount: 'é a ordem da parcela' }), 'installments[].dueDate': data('Vencimento da parcela'),
    'installments[].amountCents': centavos('Valor da parcela', { outsideAmount: 'as parcelas dividem o total da venda, e a rota confere a soma' }), 'installments[].method': texto('Forma de pagamento da parcela'),
  },
  // A versão lida na prévia vai junto (PEND-179): se o orçamento mudar até a execução, a rota recusa em vez de converter outro valor.
  fromBefore: (_input, before: Json) => ({ version: before.version }),
  amountCents: (_input, before: Json) => before.totals.totalCents,
  describe: (_input, before: Json) => ({ summary: `Transformar o orçamento ${before.number} em venda de ${reais(before.totals.totalCents)}.`, amountCents: before.totals.totalCents, effects: ['A venda entra em Vendas e as parcelas em Contas a receber.'], reversible: true, undoNote: 'Cancele a venda.' }),
  outcome: { route: 'GET /api/sales/documents/:id', judge: (document: Json) => (document.status === 'convertido' ? 'aconteceu' : 'nao_aconteceu') },
};
export const BAIXAR: FunctionCard = {
  ...base, ...body, ...umaVez, key: 'financeiro.prova_baixar', title: 'Dar baixa numa parcela', description: 'Prova.', route: 'POST /api/finance/installments/:id/settle', groups: ['financeiro'], area: 'financeiro', risk: 'alto',
  input: { params: id, body: settleBody }, preview: { kind: 'registro', route: 'GET /api/finance/installments/:id/amount-due', query: z.object({ payDate: z.string() }), input: (input: Json) => ({ params: input.params, query: { payDate: input.body.paidOn } }) },
  records: (input: Json) => [{ table: 'fin_installments', id: input.params.id }],
  fields: {
    paidOn: data('Data do pagamento'), bankAccountId: registro('Conta', { table: 'fin_bank_accounts' }), method: texto('Forma de pagamento'), principalCents: centavos('Principal'), fineCents: centavos('Multa'),
    interestCents: centavos('Juros'), discountCents: centavos('Desconto', { lowers: true }), idempotencyKey: SERVIDOR,
  },
  amountCents: (input: Json, before: Json) => valorDaBaixa(input, before) ?? Number.NaN,
  describe: (input: Json, before: Json) => ({ summary: `Dar baixa de ${valorDaBaixa(input, before) === undefined ? 'parte da parcela' : reais(valorDaBaixa(input, before)!)} em ${input.body.paidOn}.`, amountCents: valorDaBaixa(input, before), effects: ['A parcela fica paga e o valor entra na conta.'], reversible: true, undoNote: 'Estorne a baixa.' }),
};
export const CADASTRAR: FunctionCard = {
  ...base, ...body, ...umaVez, createsOnly: 'a pessoa ainda não existe', key: 'cadastros.prova_criar', title: 'Cadastrar pessoa', description: 'Prova.', route: 'POST /api/parties', groups: ['cadastrar'], area: 'cadastros', risk: 'medio',
  input: { body: createPartyBodySchema }, preview: { kind: 'entrada' }, amountCents: 'sem_valor',
  fields: {
    idempotencyKey: SERVIDOR, kind: texto('Tipo de pessoa'), 'roles[]': texto('Papel'), name: texto('Nome'), document: texto('CPF ou CNPJ'), taxpayerIndicator: texto('Contribuinte do ICMS'), 'tags[]': texto('Etiqueta'),
    'addresses[].id': registro('Código do endereço'), 'addresses[].kind': texto('Tipo de endereço'), 'addresses[].postalCode': texto('CEP'), 'addresses[].street': texto('Rua'), 'addresses[].number': texto('Número'),
    'addresses[].complement': texto('Complemento'), 'addresses[].district': texto('Bairro'), 'addresses[].city': texto('Cidade'), 'addresses[].cityIbge': texto('Código da cidade no IBGE'), 'addresses[].state': texto('Estado'),
    'addresses[].country': texto('País'), 'addresses[].countryBacen': texto('Código do país'), 'contacts[].id': registro('Código do contato'), 'contacts[].name': texto('Nome do contato'), 'contacts[].role': texto('Cargo do contato'),
    'contacts[].email': texto('E-mail do contato'), 'contacts[].phone': texto('Telefone do contato'), 'contacts[].isBilling': simNao('Contato de cobrança'), active: simNao('Ativo'), tradeName: texto('Nome fantasia'),
    stateRegistration: texto('Inscrição estadual'), stateRegistrationUf: texto('Estado da inscrição'), municipalRegistration: texto('Inscrição municipal'), foreignTaxId: texto('Documento estrangeiro'),
    foreignTaxIdAbsenceReason: texto('Motivo de não ter documento estrangeiro'), email: texto('E-mail'), phone: texto('Telefone'), mobile: texto('Celular'), birthDate: data('Nascimento'), notes: texto('Observações'),
    creditLimitCents: centavos('Limite de crédito', { outsideAmount: 'cadastrar não movimenta dinheiro; o limite aparece no resumo' }), defaultPriceListId: registro('Tabela de preços', { table: 'price_lists' }),
    defaultSalespersonId: registro('Vendedor', { table: 'salespeople' }), paymentTermsDays: quantidade('Prazo de pagamento em dias'),
  },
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
  fields: { type: texto('Tipo de nota'), previewHash: SERVIDOR, idempotencyKey: SERVIDOR, establishmentId: registro('Estabelecimento emissor') },
  records: (input: Json) => [{ table: 'sales_documents', id: input.params.saleId }],
  // K4I: a nota que não saiu vai de novo ela mesma, com a mesma referência: a linha dela muda.
  alsoUpdates: [{ table: 'fiscal_documents', of: 'sales_documents', column: 'origin_id', why: 'a nota desta venda que não saiu, enviada de novo com a mesma referência' }],
  releaseAfterWrite: 'a nota é gravada antes de ir para a SEFAZ; parar no meio deixaria uma nota enviada sem registro',
  sendsOut: 'a nota segue para a SEFAZ pelo emissor da empresa',
  fromBefore: (_input, before: Json) => ({ previewHash: before.preview.previewHash }),
  amountCents: (_input, before: Json) => before.preview.preview.totals.documentCents,
  describe: (input: Json, before: Json) => ({ summary: `Emitir ${input.body.type} de ${reais(before.preview.preview.totals.documentCents)}.`, amountCents: before.preview.preview.totals.documentCents, effects: ['A nota vai para a SEFAZ.'], reversible: false, undoNote: 'Cancele dentro do prazo.' }),
  // A nota da venda pode ter sido emitida por outra pessoa: só vale a que a trilha diz que ESTE pedido gravou.
  outcome: { route: 'GET /api/sales/:saleId/fiscal-documents', outsideProof: 'a nota só é recusada com a resposta da SEFAZ ou do emissor; a que ficou em dúvida tem estado próprio (situacao_incerta)', answered: (answer: Json) => notaVale(answer.document.status), judge: ({ documents }: Json, { touched }) => {
    const mine = documents.filter((document: Json) => touched.some(({ recordId }) => recordId === document.id));
    return mine.length === 1 ? notaVale(mine[0].status) : 'incerto';
  } },
};
export const AVISAR: FunctionCard = {
  ...base, ...body, ...umaVez, key: 'vendas.prova_avisar', title: 'Enviar a proposta por e-mail', description: 'Prova.', route: 'POST /api/sales/documents/:id/send-email', groups: ['mensagens'], area: 'vendas', risk: 'medio',
  input: { params: id, body: z.strictObject({ idempotencyKey: z.string(), message: z.string().optional(), to: z.string().optional() }) }, preview: { kind: 'registro', route: 'GET /api/sales/documents/:id' }, amountCents: 'sem_valor',
  fields: { idempotencyKey: SERVIDOR, message: texto('Mensagem'), to: texto('Para') }, records: venda, sendsOut: 'um e-mail para o cliente',
  recipients: (_input, before: Json) => [{ recordId: before.partyId, name: before.partyName ?? 'Cliente', channel: 'email' }],
  describe: (_input, before: Json) => ({ summary: `Enviar a proposta ${before.number}.`, effects: ['O cliente recebe um e-mail.'], reversible: false }),
};
/** Só terminam com a pessoa: mudança de acesso, dinheiro para fora e aprovação. */
export const PERFIL: FunctionCard = {
  ...base, ...umaVez, createsOnly: 'o perfil ainda não existe', key: 'empresa.prova_perfil', title: 'Criar perfil de acesso', description: 'Prova.', route: 'POST /api/access/profiles', groups: ['configuracoes'], area: 'empresa', risk: 'tela', exception: 'acesso', retry: { kind: 'unica' },
  countItems: () => 1, resultItems: () => 1, maxItems: 1,
  input: { body: z.strictObject({ name: z.string(), grants: z.array(z.unknown()), scopes: z.unknown() }) }, preview: { kind: 'entrada' }, amountCents: 'sem_valor',
  fields: { name: texto('Nome'), 'grants[]': estrutura('Permissão'), scopes: estrutura('Alcance') },
  describe: (input: Json) => ({ summary: `Criar o perfil ${quoted(input.body.name)}.`, effects: ['O perfil pode ser dado a alguém.'], reversible: true }),
};
const semRegistro = (key: string, route: FunctionCard['route'], exception: 'dinheiro' | 'aprovacao'): FunctionCard => ({
  ...base, ...umaVez, records: (input: Json) => [{ table: 'fin_payment_batches', id: input.params.id }], key, title: key, description: 'Prova.', route, groups: ['financeiro'], area: 'financeiro', risk: 'tela', exception, retry: { kind: 'unica' }, input: { params: id }, noBody: true, preview: { kind: 'entrada' }, amountCents: 'sem_valor',
  fields: { 'params.id': registro('Lote') },
  describe: () => ({ summary: 'Prova de ação só com a pessoa.', effects: [], reversible: false }),
});
export const PAGAR = semRegistro('financeiro.prova_pagar', 'POST /api/finance/payment-batches/:id/send', 'dinheiro');
export const APROVAR = semRegistro('financeiro.prova_aprovar', 'POST /api/finance/payment-batches/:id/approve', 'aprovacao');

export const FICHAS: ReadonlyMap<string, FunctionCard> = new Map([CONVERTER, BAIXAR, CADASTRAR, EMITIR, AVISAR, PERFIL, PAGAR, APROVAR].map((card) => [card.key, card]));
/** A prova da chave de cada rota está na própria integração: a operação repetida deixa um registro só. */
export const COM_CHAVE: Readonly<Record<string, string>> = { ...KEYED_ROUTES, ...Object.fromEntries([CONVERTER, BAIXAR, EMITIR, AVISAR].map(({ route }) => [route, 'idempotencyKey'])) };
export const GRUPOS = [...new Set([...FICHAS.values()].flatMap(({ groups, area }) => groups.map((group) => `${group}.${area}`)))].sort();

/** A rota termina, e a resposta dela não chega a tempo: é assim que um pedido fica "incerto". Vale para as chamadas seguintes desta ação. */
export const segurarResposta = (app: FastifyInstance, card: FunctionCard, ms = 8_000): MockInstance => {
  const real = app.inject.bind(app) as (options: InjectOptions) => Promise<unknown>;
  const [method, path = ''] = card.route.split(' ');
  const mine = new RegExp(`^${path.replace(/:\w+/gu, '[^/]+')}$`, 'u');
  return vi.spyOn(app, 'inject').mockImplementation((async (options: InjectOptions) => {
    const answer = await real(options);
    if (options.method === method && mine.test(String(options.url))) await new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
    return answer;
  }) as never);
};
