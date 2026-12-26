/**
 * PONTOS-W2 (achado F23) e F7-K7: o corpo, os filtros (query) e os parâmetros do caminho na documentação da API, tirados do MESMO
 * schema que a rota confere.
 *
 * Não usa o `schema.body`/`schema.querystring`/`schema.params` do Fastify de propósito: eles passariam a conferir o pedido antes da
 * rota, com outras mensagens e fora da ordem "acesso antes da validação". Aqui o schema só acompanha a rota; quem o lê é a montagem
 * do OpenAPI (`openapi-metadata.ts`).
 *
 *   schema: { ...docs('Resumo', 'Texto'), ...documentQuery(listQuery), ...documentParams(idParams) }
 *   schema: semFiltros()   // consulta que não aceita filtro nenhum
 */
import { z } from 'zod';

/** As marcas que só a montagem do OpenAPI lê. Declaradas aqui para poderem ser o `schema` inteiro de uma rota. */
declare module 'fastify' {
  interface FastifySchema {
    documentedBody?: z.ZodType;
    documentedQuery?: z.ZodType;
    documentedParams?: z.ZodType;
    documentedResponse?: DocumentedResponses;
    'x-sem-filtros'?: boolean;
  }
}

/** Código HTTP → o que volta em `data` (sucesso) ou em `error.details` (recusa), com a frase que explica quando. */
export type DocumentedResponses = Readonly<Record<number, { description: string; schema: z.ZodType }>>;

/** Como os outros: só no documento. A resposta da rota não passa a ser cortada pelo schema. */
export function documentResponse(responses: DocumentedResponses): { documentedResponse: DocumentedResponses } {
  return { documentedResponse: responses };
}

export function documentBody(schema: z.ZodType): { documentedBody: z.ZodType } {
  return { documentedBody: schema };
}

export function documentQuery(schema: z.ZodType): { documentedQuery: z.ZodType } {
  return { documentedQuery: schema };
}

export function documentParams(schema: z.ZodType): { documentedParams: z.ZodType } {
  return { documentedParams: schema };
}

/** Marca no contrato a consulta sem filtro, para não ser confundida com a que esqueceu de declarar. */
export function semFiltros(): { 'x-sem-filtros': true } {
  return { 'x-sem-filtros': true };
}

/** Nomes que querem dizer a mesma coisa no sistema inteiro. A descrição escrita no próprio campo (`.describe`) vale mais. */
const COMMON_FIELDS: Readonly<Record<string, string>> = {
  companyId: 'Empresa consultada. Sem este campo, a empresa da sessão.',
  businessUnitId: 'Filial ou unidade.',
  establishmentId: 'Estabelecimento fiscal.',
  partyId: 'Cliente ou fornecedor.',
  page: 'Número da página, a partir de 1.',
  pageSize: 'Itens por página.',
  limit: 'Máximo de itens na resposta.',
  offset: 'Quantos itens pular antes do primeiro.',
  cursor: 'Continuação da lista: o valor devolvido na resposta anterior.',
  q: 'Texto a procurar.',
  search: 'Texto a procurar.',
  from: 'Início do período.',
  to: 'Fim do período.',
  status: 'Situação.',
  id: 'Identificador do registro.',
  action: 'Nome da ação registrada na trilha.',
  active: 'Só os ativos (true) ou só os inativos (false).',
  agentId: 'Agente da Sofia.',
  assignee: 'Responsável pela conversa: o id da pessoa, "me" (quem consulta) ou "none" (sem responsável).',
  bankAccountId: 'Conta bancária.',
  basis: 'Base do cálculo.',
  belowMinimum: 'true: só o que está no estoque mínimo ou abaixo.',
  categoryId: 'Categoria.',
  channel: 'Canal da conversa.',
  code: 'Código do item.',
  competence: 'Mês de competência (AAAA-MM).',
  contractId: 'Contrato.',
  conversationId: 'Conversa.',
  costCenterId: 'Centro de custo.',
  count: 'Quantas competências mostrar.',
  customerPartyId: 'Cliente.',
  date: 'Dia consultado.',
  days: 'Janela em dias.',
  description: 'Descrição do lançamento, para a sugestão.',
  direction: 'receber (contas a receber) ou pagar (contas a pagar).',
  dueFrom: 'Vencimento a partir de.',
  dueTo: 'Vencimento até.',
  dueWithinDays: 'Só os que vencem nos próximos N dias.',
  durationMin: 'Duração do atendimento, em minutos.',
  startAt: 'Início do período.',
  endAt: 'Fim do período.',
  entered: 'Entrada no estoque: sim (já entraram) ou nao (ainda não).',
  environment: 'Ambiente fiscal da nota (produção ou teste).',
  expiringBefore: 'Lotes que vencem antes deste dia.',
  extraCostCents: 'Custo extra da produção, em centavos.',
  fileId: 'Arquivo importado.',
  firstDueDate: 'Vencimento da primeira parcela.',
  fiscalOperationRuleId: 'Regra de operação fiscal usada na nota da peça.',
  granularity: 'Agrupar por dia ou por mês.',
  groupBy: 'Como agrupar o resultado.',
  hasXml: 'true: só notas com o XML completo guardado; false: só sem.',
  installmentId: 'Parcela.',
  installments: 'Número de parcelas.',
  intervalDays: 'Dias entre as parcelas.',
  itemId: 'Produto ou serviço do cadastro.',
  kind: 'Tipo.',
  knownAt: 'Como o cadastro era conhecido neste instante (data e hora ISO 8601).',
  layoutId: 'Modelo de demonstração do resultado.',
  legacy: 'true: só as notas do sistema anterior.',
  locationId: 'Local de estoque.',
  lotId: 'Lote.',
  manifestation: 'Situação da manifestação do destinatário.',
  method: 'Forma de pagamento.',
  model: 'Modelo da nota.',
  on: 'Data de referência (vigente neste dia).',
  onlySuggested: 'true: só os produtos com compra sugerida.',
  open: 'true: só os bloqueios ainda abertos.',
  origin: 'De onde o lançamento nasceu.',
  originKind: 'Tipo da operação que gerou a nota.',
  originId: 'Operação que gerou a nota; exige originKind.',
  ownerId: 'Registro dono da reserva; o tipo vai em ownerKind.',
  ownerKind: 'O que fez a reserva.',
  payDate: 'Dia do pagamento, para calcular multa, juros e desconto.',
  payable: 'com: notas já lançadas em contas a pagar; sem: ainda não.',
  pipelineId: 'Funil de vendas.',
  priceListId: 'Tabela de preços.',
  priority: 'Prioridade da conversa.',
  productId: 'Produto.',
  professionalMemberId: 'Profissional (membro da empresa).',
  providerStatus: 'Mesmo filtro de status, com o nome usado na tela de Compras.',
  purchaseOrderId: 'Pedido de compra.',
  queueId: 'Fila de atendimento.',
  receiptId: 'Recebimento de compra.',
  recipientPartyId: 'Destinatário da nota.',
  recordId: 'Registro; usar junto com resource.',
  resource: 'Tipo de registro.',
  role: 'Papel da pessoa no cadastro (cliente, fornecedor e outros).',
  ruleId: 'Regra de automação.',
  salespersonId: 'Vendedor.',
  series: 'Série da numeração fiscal.',
  shiftId: 'Turno de caixa.',
  stageId: 'Etapa do funil.',
  state: 'Situação.',
  storeId: 'Loja do marketplace.',
  supplierPartyId: 'Fornecedor.',
  t: 'Código do link enviado ao destinatário.',
  tag: 'Etiqueta.',
  technicianMemberId: 'Técnico (membro da empresa).',
  terminalId: 'Terminal de caixa.',
  timezone: 'Fuso horário, como America/Sao_Paulo.',
  todos: 'true: os aplicativos de toda a empresa (dono ou administrador).',
  ttlSeconds: 'Validade do link de download, em segundos.',
  type: 'Tipo.',
  variantId: 'Variação do produto.',
};

/** Formato que o padrão do campo exige, dito em palavras. */
function formatHint(field: Json): string {
  const pattern = typeof field.pattern === 'string' ? new RegExp(field.pattern, 'u') : undefined;
  if (field.format === 'date-time') return ' Data e hora ISO 8601.';
  if (pattern?.test('2026-01-31')) return ' Formato AAAA-MM-DD.';
  return '';
}

type Json = Record<string, unknown>;

/** Troca os `documented*` por `body`, `querystring`, `params` e `response` em JSON Schema, só na cópia que vai para o documento. */
export function withDocumentedBody(schema: Json): Json {
  const { documentedBody, documentedQuery, documentedParams, documentedResponse, ...rest } = schema;
  const out: Json = { ...rest };
  if (documentedBody instanceof z.ZodType) out.body = jsonOf(documentedBody);
  if (documentedQuery instanceof z.ZodType) {
    const query = described(jsonOf(documentedQuery), rest.querystring);
    out.querystring = query;
    if (Object.keys(propertiesOf(query)).length === 0) out['x-sem-filtros'] = true;
  }
  if (documentedParams instanceof z.ZodType) out.params = described(jsonOf(documentedParams), rest.params);
  if (documentedResponse) out.response = { ...(rest.response as Json | undefined), ...Object.fromEntries(Object.entries(documentedResponse as DocumentedResponses).map(([status, { description, schema: answer }]) => [status, enveloped(Number(status), description, jsonOf(answer))])) };
  return documentedBody || documentedQuery || documentedParams || documentedResponse ? out : schema;
}

/** O envelope de `core/responses.ts`. */
function enveloped(status: number, description: string, content: Json): Json {
  const text = { type: 'string' };
  const common = { requestId: text, timestamp: { type: 'string', format: 'date-time' } };
  return status < 400
    ? { description, type: 'object', required: ['success', 'data', 'requestId', 'timestamp'], properties: { success: { type: 'boolean', enum: [true] }, data: content, ...common } }
    : { description, type: 'object', required: ['success', 'error', 'requestId', 'timestamp'], properties: { success: { type: 'boolean', enum: [false] }, error: { type: 'object', required: ['code', 'message'], properties: { code: text, message: text, details: content } }, ...common } };
}

function jsonOf(schema: z.ZodType): Json {
  // `input`: o que quem chama manda (com valor padrão, o campo é opcional).
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0', unrepresentable: 'any' });
  return json as Json;
}

function propertiesOf(schema: unknown): Record<string, Json> {
  const properties = (schema as { properties?: unknown } | undefined)?.properties;
  return properties && typeof properties === 'object' ? properties as Record<string, Json> : {};
}

/** Descrição do campo: a do schema Zod; senão a que a rota já tinha escrito; senão a do nome comum. */
function described(json: Json, written: unknown): Json {
  const before = propertiesOf(written);
  const properties = Object.fromEntries(Object.entries(propertiesOf(json)).map(([name, field]) => {
    const common = COMMON_FIELDS[name];
    const description = field.description ?? before[name]?.description ?? (common === undefined ? undefined : common + formatHint(field));
    return [name, description === undefined ? field : { ...field, description }];
  }));
  return { ...json, properties };
}
