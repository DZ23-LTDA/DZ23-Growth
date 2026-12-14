/**
 * F5-E1: erros da ordem de serviço — `{ code, message }` em português, com a próxima ação, e o status HTTP. Os erros do
 * banco (gatilhos da migração 20261213000350, recusa por SQLSTATE) viram estes códigos em `serviceOrderErrorFromDatabase`.
 */
const ERRORS = {
  SERVICE_ORDER_NOT_FOUND: { status: 404, message: 'Ordem de serviço não encontrada nesta empresa. Confira o número na lista de ordens de serviço.' },
  SERVICE_ORDER_ATTACHMENT_NOT_FOUND: { status: 404, message: 'Anexo não encontrado nesta ordem de serviço. Atualize a tela e tente de novo.' },
  SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND: { status: 422, message: 'Modelo de checklist não encontrado nesta empresa. Escolha um modelo da lista.' },
  SERVICE_ORDER_INVALID_TRANSITION: { status: 409, message: 'A ordem de serviço não pode passar para este estado agora. Veja as próximas etapas permitidas.' },
  SERVICE_ORDER_ACCEPTANCE_REQUIRED: { status: 409, message: 'A empresa exige o aceite do cliente para concluir a ordem de serviço. Colete o aceite e tente de novo.' },
  SERVICE_ORDER_CONTENT_CHANGED: { status: 409, message: 'A ordem de serviço mudou depois que o resumo foi mostrado ao cliente. Mostre o resumo atualizado e colete o aceite de novo.' },
  SERVICE_ORDER_CONCURRENT_UPDATE: { status: 409, message: 'Outra pessoa alterou esta ordem de serviço agora há pouco. Atualize a tela e refaça a alteração.' },
  SERVICE_ORDER_NOT_EDITABLE: { status: 409, message: 'O conteúdo da ordem de serviço só muda até a execução. Volte a ordem para execução, com o motivo, para alterar.' },
  SERVICE_ORDER_ALREADY_ACCEPTED: { status: 409, message: 'Esta ordem de serviço já tem o aceite do cliente. Abra a ordem para ver o aceite gravado.' },
  SERVICE_ORDER_BILLING_REQUIRED: { status: 409, message: 'Faturar a ordem de serviço é feito pelo botão Faturar, com a prévia da cobrança.' },
  SERVICE_ORDER_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de repetição já foi usada com outro pedido. Gere uma chave nova para um pedido diferente.' },
  SERVICE_ORDER_PHOTO_LIMIT: { status: 409, message: 'A ordem de serviço chegou ao limite de fotos. Apague uma foto que não serve antes de incluir outra.' },
  DOCUMENT_UNDER_LEGAL_RETENTION: { status: 409, message: 'A foto está sob guarda (faz parte do conteúdo enviado ao aceite ou de uma ordem fora da edição) e não pode ser apagada durante o prazo da guarda.' },
  SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID: { status: 400, message: 'Chave de repetição fora do formato: use de 16 a 128 caracteres (letras, números, ponto, dois-pontos, hífen ou sublinhado).' },
  SERVICE_ORDER_CUSTOMER_NOT_FOUND: { status: 422, message: 'Cliente não encontrado nesta empresa. Escolha um cliente do cadastro de pessoas.' },
  SERVICE_ORDER_PRODUCT_NOT_FOUND: { status: 422, message: 'Produto da peça não encontrado nesta empresa. Escolha um produto do catálogo.' },
  SERVICE_ORDER_MEMBER_NOT_FOUND: { status: 422, message: 'O técnico ou o vendedor escolhido não é membro ativo desta empresa. Escolha uma pessoa da equipe da empresa.' },
  SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND: { status: 422, message: 'Unidade de negócio não encontrada nesta empresa. Escolha uma unidade da lista.' },
  SERVICE_ORDER_LOCATION_NOT_FOUND: { status: 422, message: 'Depósito da peça não encontrado nesta empresa. Escolha um depósito da lista em Estoque → Depósitos.' },
  SERVICE_ORDER_BUSINESS_UNIT_REQUIRED: { status: 422, message: 'Escolha a unidade de negócio da ordem de serviço (você tem acesso a mais de uma).' },
  SERVICE_ORDER_BUSINESS_UNIT_DENIED: { status: 403, message: 'Você não tem acesso a esta unidade de negócio. Escolha uma das suas unidades.' },
  SERVICE_ORDER_ITEM_INVALID: { status: 422, message: 'Item da ordem de serviço fora das regras. Confira tipo, produto, quantidade em milésimos, preço e desconto em centavos.' },
  SERVICE_ORDER_ITEM_NOT_FOUND: { status: 422, message: 'Um item enviado para edição não existe nesta ordem de serviço. Atualize a tela e refaça a edição.' },
  SERVICE_ORDER_TOTAL_INVALID: { status: 422, message: 'O total da ordem de serviço passou do limite. Divida os itens em mais de uma ordem de serviço.' },
  SERVICE_ORDER_REASON_REQUIRED: { status: 422, message: 'Informe o motivo (de 3 a 500 caracteres) para esta mudança de estado.' },
  SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID: { status: 422, message: 'Modelo de checklist fora das regras: de 1 a 100 itens, chave única (a-z, 0-9, _), rótulo e tipo sim_nao, texto ou numero.' },
  SERVICE_ORDER_CHECKLIST_ANSWER_INVALID: { status: 422, message: 'Resposta do checklist fora das regras: sim/não para sim_nao, texto de até 1000 caracteres ou número com ponto decimal para numero, só para itens do modelo.' },
  SERVICE_ORDER_PHOTO_INVALID: { status: 422, message: 'O arquivo não é uma foto JPEG, PNG ou WebP válida (o conteúdo, o tipo e a extensão precisam bater). Envie outra foto.' },
  SERVICE_ORDER_PHOTO_TOO_LARGE: { status: 422, message: 'A foto passa de 10 MiB. Reduza a foto e envie de novo.' },
  SERVICE_ORDER_SIGNATURE_INVALID: { status: 422, message: 'A imagem do traço precisa ser um PNG válido de até 512 KiB. Peça para o cliente assinar de novo.' },
  SERVICE_ORDER_SIGNER_INVALID: { status: 422, message: 'Informe o nome de quem aceita (de 2 a 200 caracteres) e, se quiser, o CPF ou CNPJ só com números.' },
  SERVICE_ORDER_CONTENT_HASH_INVALID: { status: 422, message: 'Resumo do aceite fora do formato. Abra o resumo da ordem de serviço de novo e colete o aceite.' },
  ACCESS_OWN_ONLY: { status: 403, message: 'Você só pode mexer em ordens de serviço suas (em que você é o técnico ou o vendedor).' },
  SERVICE_ORDER_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos está fora do ar e nada foi gravado. Tente de novo em instantes.' },
} as const satisfies Record<string, { status: number; message: string }>;

export type ServiceOrderErrorCode = keyof typeof ERRORS;
export const SERVICE_ORDER_ERROR_CODES = Object.freeze(Object.keys(ERRORS) as ServiceOrderErrorCode[]);

export function serviceOrderErrorStatus(code: ServiceOrderErrorCode): number {
  return ERRORS[code].status;
}

export class ServiceOrderError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ServiceOrderErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'ServiceOrderError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Gatilho do banco (HINT `DZ23_<código>`) → código do domínio. */
const HINTS: Readonly<Record<string, ServiceOrderErrorCode>> = {
  DZ23_SERVICE_ORDER_INVALID_TRANSITION: 'SERVICE_ORDER_INVALID_TRANSITION',
  DZ23_SERVICE_ORDER_ACCEPTANCE_REQUIRED: 'SERVICE_ORDER_ACCEPTANCE_REQUIRED',
  DZ23_SERVICE_ORDER_NOT_EDITABLE: 'SERVICE_ORDER_NOT_EDITABLE',
  DZ23_SERVICE_ORDER_FINAL: 'SERVICE_ORDER_INVALID_TRANSITION',
  DZ23_SERVICE_ORDER_VERSION_REQUIRED: 'SERVICE_ORDER_CONCURRENT_UPDATE',
  DZ23_DOCUMENT_UNDER_LEGAL_RETENTION: 'DOCUMENT_UNDER_LEGAL_RETENTION',
  DZ23_SERVICE_ORDER_ALREADY_ACCEPTED: 'SERVICE_ORDER_ALREADY_ACCEPTED',
  // FIX-F5-O1: o aceite só aponta para o anexo do traço (tipo assinatura) da mesma OS.
  DZ23_SERVICE_ORDER_SIGNATURE_ATTACHMENT_INVALID: 'SERVICE_ORDER_SIGNATURE_INVALID',
};

type PgLike = { code?: unknown; hint?: unknown; constraint?: unknown; cause?: unknown };

/** Procura o erro do `pg` na cadeia de causas (o Drizzle embrulha). */
export function postgresErrorOf(error: unknown): { code: string | null; hint: string | null; constraint: string | null } {
  let current = error as PgLike | null | undefined;
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
      return {
        code: current.code,
        hint: typeof current.hint === 'string' ? current.hint : null,
        constraint: typeof current.constraint === 'string' ? current.constraint : null,
      };
    }
    current = current.cause as PgLike | null | undefined;
  }
  return { code: null, hint: null, constraint: null };
}

/** Erro do banco que tem tradução no domínio; `null` = não é um deles (segue como está). */
export function serviceOrderErrorFromDatabase(error: unknown): ServiceOrderError | null {
  if (error instanceof ServiceOrderError) return error;
  const pg = postgresErrorOf(error);
  if (pg.code === null) return null;
  if (pg.hint && HINTS[pg.hint]) return new ServiceOrderError(HINTS[pg.hint]!);
  if (pg.code === '40P01' || pg.code === '40001' || pg.code === '55P03') return new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
  if (pg.code === '23503') {
    if (pg.constraint?.includes('customer')) return new ServiceOrderError('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
    if (pg.constraint?.includes('product')) return new ServiceOrderError('SERVICE_ORDER_PRODUCT_NOT_FOUND');
    if (pg.constraint?.includes('business_unit')) return new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND');
    // Junção F5 onda 1: service_order_items_location_fkey (depósito de outra empresa ou inexistente).
    if (pg.constraint?.includes('location')) return new ServiceOrderError('SERVICE_ORDER_LOCATION_NOT_FOUND');
  }
  return null;
}
