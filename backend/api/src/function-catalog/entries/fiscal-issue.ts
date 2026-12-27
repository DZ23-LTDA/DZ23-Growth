/**
 * F7-FILA-EXTERNA (b): as nove funções que emitem nota. DESLIGADAS: não estão em `ACTION_CARDS`, então nenhuma IA as vê (R-F7-84). Ficam prontas, e
 * conferidas em `function-fiscal-cards.test.ts`, para a hora de ligar.
 *
 * `alsoUpdates` diz o que muda além do registro citado. Emitir de novo a nota que não saiu muda a MESMA linha (F7-FIX-K4I), e a devolução autorizada dá
 * baixa nas parcelas da venda (F4-H4). Mudança que a ficha não diz é recusada pelo banco (`database/record-guard.ts`).
 */
import { z } from 'zod';

import { createFiscalDocumentBody, retryFiscalDocumentBody } from '../../plugins/fiscal-documents.js';
import { fiscalPreviewBody } from '../../plugins/fiscal-preview.js';
import { complementaryIssueBody, complementaryPreviewBody, returnIssueBody, returnPreviewBody } from '../../plugins/fiscal-returns.js';
import { conversationInvoiceBody, conversationInvoicePreviewBody } from '../../plugins/inbox-links.js';
import { saleInvoiceBody, saleInvoicePreviewBody } from '../../plugins/sales-fiscal.js';

import type { ActionField, ActionFields, AlsoUpdates, FunctionCard, FunctionPreview, OutcomeVerdict } from '../types.js';

type Sent<Body> = { params: { id: string; saleId: string; cycleId: string }; body: Body };
type Calculated = { previewHash: string; totals: { documentCents: number } };
type Note = { id: string; status: string; previewHash: string; totals: { documentCents: number } };
type Notes = { documents: readonly Note[] };

const field = (as: ActionField['as']) => (label: string, more: Partial<ActionField> = {}): ActionField => ({ label, as, ...more });
const text = field('texto');
const date = field('data');
const yesNo = field('sim_nao');
const cents = field('centavos');
const amount = field('quantidade');
const record = field('registro');
const inTotal = { outsideAmount: 'entra no total calculado, que aparece no resumo' };

const reais = (value: number): string => `R$ ${(value / 100).toFixed(2).replace('.', ',')}`;
const verdict = (status: string): OutcomeVerdict => (status === 'autorizada' ? 'aconteceu' : status === 'rejeitada' || status === 'denegada' || status === 'erro_envio' ? 'nao_aconteceu' : 'incerto');

const ISSUED_AGAIN = 'a nota desta operação que não saiu, enviada de novo com a mesma referência';
const notesOf = (of: string): AlsoUpdates => ({ table: 'fiscal_documents', of, column: 'origin_id', why: ISSUED_AGAIN });
const ORIGIN = 'a ligação entre a nota e a operação de onde ela veio';

const CONFIRMED = { previewHash: 'servidor', idempotencyKey: 'servidor' } as const satisfies ActionFields;
const base = {
  groups: ['fiscal'], area: 'fiscal', risk: 'alto', foreignText: false, directory: false, since: 1, version: 1,
  releaseAfterWrite: 'a nota é gravada antes de ir para a SEFAZ; parar no meio deixaria uma nota enviada sem registro',
  sendsOut: 'a nota segue para a SEFAZ ou para a prefeitura pelo emissor da empresa',
  retry: { kind: 'chave', field: 'idempotencyKey' },
} as const satisfies Partial<FunctionCard>;
const OUTSIDE_PROOF = 'a nota só é recusada com a resposta da SEFAZ ou do emissor; a que ficou em dúvida tem estado próprio (situacao_incerta)';
const answered = (answer: unknown): OutcomeVerdict => verdict((answer as { document: Note }).document.status);

/** Só vale a nota que a trilha diz que ESTE pedido gravou: outra pode ter sido emitida por outra pessoa. */
const byOperation = (route: string): NonNullable<FunctionCard['outcome']> => ({
  route, outsideProof: OUTSIDE_PROOF, answered,
  judge: (answer, { touched }) => {
    const mine = (answer as Notes).documents.filter(({ id }) => touched.some(({ recordId }) => recordId === id));
    return mine.length === 1 ? verdict(mine[0]!.status) : 'incerto';
  },
});
/** A consulta que não mostra a nota nova: a resposta da rota diz o fim; sem ela, uma pessoa confere. */
const byAnswer = (route: string): NonNullable<FunctionCard['outcome']> => ({ route, answered });

const describe = (what: string, value: (input: unknown, before: unknown) => number): Pick<FunctionCard, 'amountCents' | 'describe'> => ({
  amountCents: value,
  describe: (input, before) => ({
    summary: `${what} de ${reais(value(input, before))}.`, amountCents: value(input, before), effects: ['A nota vai para a SEFAZ ou para a prefeitura.'], reversible: false,
    undoNote: 'Depois de autorizada, só cancelando dentro do prazo.',
  }),
});

/* Venda, caixa, mês do contrato e conversa: a prévia é a da própria operação. */

type OperationPreview = { preview: { previewHash: string; preview: Calculated } };
const operationTotal = (_input: unknown, before: unknown): number => (before as OperationPreview).preview.preview.totals.documentCents;
const operation = {
  ...base, countItems: 'um', input: { body: saleInvoiceBody }, fields: { type: text('Tipo de nota'), establishmentId: record('Estabelecimento emissor'), ...CONFIRMED },
  fromBefore: (_input: unknown, before: unknown) => ({ previewHash: (before as OperationPreview).preview.previewHash }),
} as const satisfies Partial<FunctionCard>;
const operationPreview = (route: string): FunctionPreview => ({
  kind: 'rota', route, body: saleInvoicePreviewBody,
  input: (input) => { const { params, body: { type, establishmentId } } = input as Sent<z.infer<typeof saleInvoiceBody>>; return { params, body: { type, ...(establishmentId ? { establishmentId } : {}) } }; },
});

const SALE: FunctionCard = {
  ...operation, ...describe('Emitir a nota da venda', operationTotal), key: 'notas.emitir_da_venda', title: 'Emitir a nota de uma venda', description: 'Emite a nota fiscal de uma venda já registrada, com os impostos da prévia.',
  keywords: ['emitir nota', 'tirar nota', 'fazer nota', 'faturar'], route: 'POST /api/sales/:saleId/fiscal-documents', input: { params: z.strictObject({ saleId: z.uuid() }), body: saleInvoiceBody },
  preview: operationPreview('POST /api/sales/:saleId/fiscal-documents/preview'), records: (input) => [{ table: 'sales_documents', id: (input as Sent<unknown>).params.saleId }],
  alsoUpdates: [notesOf('sales_documents')], outcome: byOperation('GET /api/sales/:saleId/fiscal-documents'),
};
const COUNTER: FunctionCard = {
  ...operation, ...describe('Emitir a nota da venda do caixa', operationTotal), key: 'notas.emitir_do_caixa', title: 'Emitir a nota de uma venda do caixa', description: 'Emite a NFC-e, ou a NF-e com cliente identificado, de uma venda do caixa.',
  keywords: ['cupom fiscal', 'nfce'], route: 'POST /api/pos/sales/:id/fiscal-documents', input: { params: z.strictObject({ id: z.uuid() }), body: saleInvoiceBody },
  preview: operationPreview('POST /api/pos/sales/:id/fiscal-documents/preview'), records: (input) => [{ table: 'pos_sales', id: (input as Sent<unknown>).params.id }],
  alsoUpdates: [notesOf('pos_sales')], outcome: byOperation('GET /api/pos/sales/:id/fiscal-documents'),
};
const CONTRACT_MONTH: FunctionCard = {
  ...operation, ...describe('Emitir a nota do mês do contrato', operationTotal), key: 'notas.emitir_do_contrato', title: 'Emitir a nota do mês de um contrato', description: 'Emite a nota de um mês já cobrado de um contrato recorrente.',
  keywords: ['nota da mensalidade'], route: 'POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents', input: { params: z.strictObject({ id: z.uuid(), cycleId: z.uuid() }), body: saleInvoiceBody },
  fields: { 'params.id': record('Contrato'), 'params.cycleId': record('Mês do contrato'), ...operation.fields },
  preview: operationPreview('POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents/preview'),
  records: (input) => { const { id, cycleId } = (input as Sent<unknown>).params; return [{ table: 'sales_contracts', id }, { table: 'sales_contract_billings', id: cycleId }]; },
  // A origem da nota é "contrato:mês", que não é um código: chega-se a ela pela ligação que a emissão grava.
  alsoUpdates: [
    { table: 'fiscal_document_origins', of: 'sales_contract_billings', column: 'contract_billing_id', why: ORIGIN },
    { table: 'fiscal_documents', of: 'fiscal_document_origins', from: 'fiscal_document_id', why: ISSUED_AGAIN },
  ],
  outcome: byOperation('GET /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents'),
};
type ConversationPreview = { previewHash: string; preview: Calculated };
const CONVERSATION: FunctionCard = {
  ...operation, ...describe('Emitir a nota da venda pela conversa', (_input, before) => (before as ConversationPreview).preview.totals.documentCents),
  key: 'notas.emitir_pela_conversa', title: 'Emitir a nota da venda pela conversa', description: 'Emite a nota de uma venda do cliente ligado à conversa.', keywords: ['nota pelo whatsapp'],
  route: 'POST /api/inbox/v2/conversations/:id/actions/invoice', input: { params: z.strictObject({ id: z.uuid() }), body: conversationInvoiceBody },
  fields: { saleId: record('Venda'), type: text('Tipo de nota'), establishmentId: record('Estabelecimento emissor'), previewHash: 'servidor' }, retry: { kind: 'chave', field: 'idempotency-key' },
  preview: {
    kind: 'rota', route: 'POST /api/inbox/v2/conversations/:id/actions/invoice-preview', body: conversationInvoicePreviewBody,
    input: (input) => { const { params, body: { saleId, type, establishmentId } } = input as Sent<z.infer<typeof conversationInvoiceBody>>; return { params, body: { saleId, type, ...(establishmentId ? { establishmentId } : {}) } }; },
  },
  fromBefore: (_input, before) => ({ previewHash: (before as ConversationPreview).previewHash }),
  records: (input) => { const { params, body } = input as Sent<z.infer<typeof conversationInvoiceBody>>; return [{ table: 'inbox_conversations', id: params.id }, { table: 'sales_documents', id: body.saleId }]; },
  alsoUpdates: [notesOf('sales_documents')],
  outcome: { route: 'GET /api/inbox/v2/conversations/:id/panel', answered: (answer) => verdict((answer as { record: Note }).record.status) },
};

/* Nota avulsa e nova tentativa: os dados vêm no pedido, e o valor é o do cálculo. */

const manualFields = (at: string): ActionFields => ({
  [`${at}factDate`]: date('Data da operação'), [`${at}recipientPartyId`]: record('Destinatário', { table: 'parties' }), [`${at}referencedDocumentId`]: record('Nota de referência'),
  [`${at}items[].itemId`]: text('Item'), [`${at}items[].description`]: text('Descrição do item'), [`${at}items[].quantity`]: text('Quantidade do item'),
  [`${at}items[].unitPriceCents`]: cents('Preço do item', inTotal), [`${at}items[].productId`]: record('Produto', { table: 'catalog_items' }), [`${at}notes`]: text('Observações'),
  [`${at}payments[].method`]: text('Forma de pagamento'), [`${at}payments[].amountCents`]: cents('Valor do pagamento', { outsideAmount: 'diz como a nota foi paga, sem mudar o total' }),
  [`${at}payments[].dueDate`]: date('Vencimento do pagamento'), [`${at}fiscal.operationRuleId`]: record('Regra da operação'), [`${at}fiscal.recipient.kind`]: text('Tipo do destinatário'),
  [`${at}fiscal.recipient.uf`]: text('Estado do destinatário'), [`${at}fiscal.recipient.cityIbge`]: text('Cidade do destinatário (IBGE)'), [`${at}fiscal.recipient.icmsTaxpayer`]: text('Contribuinte do ICMS'),
  [`${at}fiscal.recipient.finalConsumer`]: yesNo('Consumidor final'), [`${at}fiscal.header.freightCents`]: cents('Frete', inTotal), [`${at}fiscal.header.insuranceCents`]: cents('Seguro', inTotal),
  [`${at}fiscal.header.otherCents`]: cents('Outras despesas', inTotal), [`${at}fiscal.header.discountCents`]: cents('Desconto da nota', inTotal), [`${at}fiscal.header.serviceCityIbge`]: text('Cidade do serviço (IBGE)'),
  [`${at}fiscal.header.withholding.federal`]: text('Retenção federal'), [`${at}fiscal.header.withholding.irrf`]: yesNo('Reter IRRF'), [`${at}fiscal.header.withholding.inss`]: yesNo('Reter INSS'),
  [`${at}fiscal.originalFactDate`]: date('Data da nota original'), [`${at}fiscal.items[].itemId`]: text('Item do cálculo'), [`${at}fiscal.items[].description`]: text('Descrição no cálculo'),
  [`${at}fiscal.items[].ncm`]: text('NCM'), [`${at}fiscal.items[].cest`]: text('CEST'), [`${at}fiscal.items[].origin`]: amount('Origem da mercadoria', { outsideAmount: 'é um código, de 0 a 8' }),
  [`${at}fiscal.items[].nbs`]: text('NBS'), [`${at}fiscal.items[].lc116`]: text('Item da lista de serviços'), [`${at}fiscal.items[].cclasstrib`]: text('Classificação tributária'),
  [`${at}fiscal.items[].indOp`]: text('Indicador da operação'), [`${at}fiscal.items[].quantity`]: text('Quantidade no cálculo'), [`${at}fiscal.items[].unitCents`]: cents('Preço no cálculo', inTotal),
  [`${at}fiscal.items[].discountCents`]: cents('Desconto do item', inTotal), [`${at}fiscal.items[].selectiveTaxTrigger`]: yesNo('Imposto Seletivo no item'),
});
const ONE_NOTE = { countItems: () => 1, resultItems: () => 1, maxItems: 1 } as const;

const STANDALONE: FunctionCard = {
  ...base, ...ONE_NOTE, ...describe('Emitir a nota', (_input, before) => (before as { preview: Calculated }).preview.totals.documentCents),
  key: 'notas.emitir_avulsa', title: 'Emitir nota fiscal avulsa', description: 'Emite uma nota com os dados informados. Nota de transporte, de conteúdo e manifesto, só na tela.', keywords: ['emitir nota', 'tirar nota', 'fazer nota'],
  route: 'POST /api/fiscal/v2/documents', input: { body: createFiscalDocumentBody },
  fields: {
    type: text('Tipo de nota'), establishmentId: record('Estabelecimento emissor'), manualOperationId: record('Código da operação'), 'origin.kind': text('Origem'), 'origin.id': text('Código da origem'),
    ...manualFields('manual.'), ...CONFIRMED,
  },
  preview: {
    kind: 'rota', route: 'POST /api/fiscal/preview', body: fiscalPreviewBody,
    // Por origem guardada não há esta prévia: o corpo não passa no esquema, e o pedido para antes de qualquer efeito.
    input: (input) => { const { body } = input as Sent<z.infer<typeof createFiscalDocumentBody>>; return { body: 'manual' in body ? { establishmentId: body.establishmentId, type: body.type, purpose: 'venda', factDate: body.manual.factDate, draft: body.manual.fiscal } : {} }; },
  },
  fromBefore: (_input, before) => ({ previewHash: (before as { preview: Calculated }).preview.previewHash }),
  // A que não saiu vai de novo por `notas.emitir_de_novo`, que cita a própria nota.
  records: (input) => { const { body } = input as Sent<z.infer<typeof createFiscalDocumentBody>>; return [{ table: 'company_establishments', id: body.establishmentId }]; },
  alsoUpdates: [], outcome: byAnswer('GET /api/fiscal/v2/documents'),
};
const AGAIN: FunctionCard = {
  ...base, ...ONE_NOTE, ...describe('Emitir de novo a nota', (_input, before) => (before as { document: Note }).document.totals.documentCents),
  key: 'notas.emitir_de_novo', title: 'Tentar emitir de novo uma nota rejeitada', description: 'Emite de novo a nota que foi recusada ou que não saiu, depois de corrigir o motivo.', keywords: ['nota rejeitada'],
  route: 'POST /api/fiscal/v2/documents/:id/retry', input: { params: z.strictObject({ id: z.uuid() }), body: retryFiscalDocumentBody }, fields: { ...manualFields('manual.'), ...CONFIRMED },
  preview: { kind: 'registro', route: 'GET /api/fiscal/v2/documents/:id' },
  // A prévia da nota que está lá. Se a operação mudou, a rota recusa (409 FISCAL_PREVIEW_STALE), e a pessoa emite pela tela.
  fromBefore: (_input, before) => ({ previewHash: (before as { document: Note }).document.previewHash }),
  records: (input) => [{ table: 'fiscal_documents', id: (input as Sent<unknown>).params.id }], alsoUpdates: [], outcome: byAnswer('GET /api/fiscal/v2/documents/:id'),
};

/* Devolução e complementar: gravam um pedido novo e uma nota nova. */

type RequestPreview = { preview: { previewHash: string; preview: Calculated } };
const requestTotal = (_input: unknown, before: unknown): number => (before as RequestPreview).preview.preview.totals.documentCents;
const requested = { ...base, fromBefore: (_input: unknown, before: unknown) => ({ previewHash: (before as RequestPreview).preview.previewHash }) } as const satisfies Partial<FunctionCard>;
const returned = {
  ...requested, countItems: (input: unknown) => (input as Sent<z.infer<typeof returnIssueBody>>).body.lines.length, resultItems: () => 1, maxItems: 990,
  input: { params: z.strictObject({ id: z.uuid() }), body: returnIssueBody },
  fields: { 'lines[].itemId': text('Item devolvido'), 'lines[].quantity': text('Quantidade devolvida'), operationRuleId: record('Regra da operação'), ...CONFIRMED },
} as const satisfies Partial<FunctionCard>;
const returnPreview = (route: string): FunctionPreview => ({
  kind: 'rota', route, body: returnPreviewBody,
  input: (input) => { const { params, body: { lines, operationRuleId } } = input as Sent<z.infer<typeof returnIssueBody>>; return { params, body: { lines, ...(operationRuleId === undefined ? {} : { operationRuleId }) } }; },
});
const ABATED = 'o título da venda devolvida, que recebe o abatimento';

const RETURN: FunctionCard = {
  ...returned, ...describe('Emitir a devolução', requestTotal), key: 'notas.emitir_devolucao', title: 'Emitir nota de devolução', description: 'Emite a nota de devolução de uma nota sua, no todo ou em parte, e abate o valor das parcelas abertas.',
  keywords: ['devolver'], route: 'POST /api/fiscal/v2/documents/:id/returns', preview: returnPreview('POST /api/fiscal/v2/documents/:id/returns/preview'),
  records: (input) => [{ table: 'fiscal_documents', id: (input as Sent<unknown>).params.id }],
  alsoUpdates: [
    { table: 'fiscal_document_origins', of: 'fiscal_documents', column: 'fiscal_document_id', why: ORIGIN },
    { table: 'sales_documents', of: 'fiscal_document_origins', from: 'sales_document_id', why: 'a venda da nota devolvida' },
    { table: 'pos_sales', of: 'fiscal_document_origins', from: 'pos_sale_id', why: 'a venda do caixa da nota devolvida' },
    { table: 'fin_documents', of: 'sales_documents', column: 'origin_ref', why: ABATED },
    { table: 'fin_documents', of: 'pos_sales', column: 'origin_ref', why: ABATED },
    { table: 'fin_installments', of: 'fin_documents', column: 'document_id', why: 'as parcelas abertas da venda devolvida' },
  ],
  outcome: byAnswer('GET /api/fiscal/v2/documents/:id/returns'),
};
const COMPLEMENT: FunctionCard = {
  ...requested, countItems: 'um', ...describe('Emitir a nota complementar', requestTotal), key: 'notas.emitir_complementar', title: 'Emitir nota complementar', description: 'Emite a nota que aumenta o valor de um item de uma nota já autorizada.',
  keywords: ['complementar nota'], route: 'POST /api/fiscal/v2/documents/:id/complementary', input: { params: z.strictObject({ id: z.uuid() }), body: complementaryIssueBody },
  fields: { kind: text('O que completar'), itemId: text('Item'), amountCents: cents('Valor a mais'), reason: text('Motivo'), operationRuleId: record('Regra da operação'), ...CONFIRMED },
  preview: {
    kind: 'rota', route: 'POST /api/fiscal/v2/documents/:id/complementary/preview', body: complementaryPreviewBody,
    input: (input) => { const { params, body: { previewHash: _hash, idempotencyKey: _key, ...body } } = input as Sent<z.infer<typeof complementaryIssueBody>>; return { params, body }; },
  },
  records: (input) => [{ table: 'fiscal_documents', id: (input as Sent<unknown>).params.id }], alsoUpdates: [], outcome: byAnswer('GET /api/fiscal/v2/documents/:id/returns'),
};
const SUPPLIER_RETURN: FunctionCard = {
  ...returned, ...describe('Emitir a devolução ao fornecedor', requestTotal), key: 'notas.emitir_devolucao_compra', title: 'Emitir a devolução de uma nota recebida', description: 'Emite a nota que devolve ao fornecedor o que veio numa nota recebida. A conta a pagar não muda.',
  keywords: ['devolver ao fornecedor'], route: 'POST /api/fiscal/v2/received/:id/returns', preview: returnPreview('POST /api/fiscal/v2/received/:id/returns/preview'),
  records: (input) => [{ table: 'fiscal_received_documents', id: (input as Sent<unknown>).params.id }], alsoUpdates: [], outcome: byAnswer('GET /api/fiscal/v2/received/:id'),
};

export const FISCAL_ISSUE_CARDS: readonly FunctionCard[] = [STANDALONE, AGAIN, RETURN, COMPLEMENT, SUPPLIER_RETURN, SALE, COUNTER, CONTRACT_MONTH, CONVERSATION];