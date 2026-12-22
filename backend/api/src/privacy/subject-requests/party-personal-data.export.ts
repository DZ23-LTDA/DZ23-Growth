import { isOpenReceivableStatus } from './party-anonymizer.js';

import type {
  ExportAddress,
  ExportContact,
  ExportContract,
  ExportCreditCheck,
  ExportFinance,
  ExportFiscal,
  ExportOpportunity,
  ExportPrivacyRequest,
  ExportReceivable,
  ExportSale,
  ExportServiceOrder,
  ExportSubject,
  PartyPersonalDataSource,
} from './subject-requests.types.js';

/**
 * F2-H3: exportação dos dados pessoais do titular (LGPD art. 18, II e V — acesso e portabilidade),
 * em JSON estruturado e legível por máquina. Função pura sobre o que o repositório leu SÓ da pessoa
 * pedida (`PartyPersonalDataSource`): cadastro, endereços, contatos, resumo de vendas e títulos,
 * contratos, oportunidades, consultas de crédito (só o resumo — nunca o relatório bruto do provedor),
 * linhas de importação ligadas, pedidos de privacidade e a contagem de eventos da trilha de auditoria.
 *
 * F3-H1: seção `finance` — títulos a receber e a pagar (com as parcelas), baixas, cobranças, mensagens da
 * régua (só canal, situação e envio: o corpo nunca é guardado), Pix Automático e linhas de extrato da pessoa.
 * Depois da anonimização os registros continuam (guarda legal), com o rótulo no lugar do nome.
 *
 * F4-H5: seção `fiscal` — notas em que a pessoa é destinatária (lista, chave, número, valor, data, situação e os arquivos
 * XML/PDF, entregues sob pedido), notas que ela emitiu contra a empresa (recebidas, pelo documento dela) e os envios da nota a
 * ela (e-mail só mascarado). O NIF do estrangeiro sai no cadastro.
 *
 * FIX-O11D (REQ-F5-121): seção `serviceOrders` — as ordens de serviço em que a pessoa é a cliente (dados, itens, checklist, aceite
 * e a referência das fotos e do traço da assinatura; nunca o caminho do arquivo). Depois da anonimização a OS continua (guarda),
 * com o aceite anonimizado. FIX-PEND-88 (decisão da dona de 22/12/2026; CDC art. 27; LGPD art. 7º, VI e art. 16): fotos e traço ficam
 * guardados 5 anos depois do fechamento da OS, mesmo depois da anonimização, e são apagados no fim do prazo (rotina `expurgo-midia-os`);
 * a lista continua mostrando a referência, com `purgedAt` = quando o arquivo foi apagado.
 */
export const PERSONAL_DATA_EXPORT_FORMAT = 'dz23.lgpd.titular.v1';

export interface PartyPersonalDataExport {
  format: typeof PERSONAL_DATA_EXPORT_FORMAT;
  exportedAt: string;
  legalNotice: string;
  subject: ExportSubject;
  addresses: ExportAddress[];
  contacts: ExportContact[];
  sales: { count: number; totalCents: number; documents: ExportSale[] };
  receivables: { count: number; openCount: number; items: ExportReceivable[] };
  contracts: ExportContract[];
  opportunities: ExportOpportunity[];
  creditChecks: { count: number; items: ExportCreditCheck[] };
  importRows: { count: number };
  privacyRequests: ExportPrivacyRequest[];
  auditEvents: { count: number };
  /** F3-H1: o financeiro novo da pessoa (listas vazias quando não há nada). */
  finance: ExportFinance;
  /** F4-H5: o fiscal da pessoa (listas vazias quando não há nada). */
  fiscal: ExportFiscal;
  /** FIX-O11D: as ordens de serviço da pessoa (lista vazia quando não há). */
  serviceOrders: { count: number; items: ExportServiceOrder[] };
}

/** F4-H5: sem nada fiscal da pessoa. */
export const EMPTY_FISCAL_EXPORT: Readonly<ExportFiscal> = Object.freeze({ documents: [], received: [], deliveries: [] }) as Readonly<ExportFiscal>;

export const EMPTY_FINANCE_EXPORT: Readonly<ExportFinance> = Object.freeze({
  titles: [], settlements: [], charges: [], dunningMessages: [], pixMandates: [], bankTransactions: [],
}) as Readonly<ExportFinance>;

const CANCELLED_SALE_STATUSES: ReadonlySet<string> = new Set(['cancelada', 'cancelado', 'recusado', 'expirado']);

export const PERSONAL_DATA_EXPORT_NOTICE = 'Dados pessoais do titular guardados por esta empresa (LGPD art. 18, II e V). '
  + 'Vendas, pedidos, contas a receber e o financeiro (títulos, baixas, cobranças, extrato e Pix Automático) são guardados pelo prazo '
  + 'de cada classe documental (no mínimo 5 anos, até 31/12 do 5º ano depois do fato; mais, enquanto houver título em aberto, cobrança, '
  + 'parcelamento ou processo) por obrigação fiscal e contábil (LGPD art. 16, I). '
  // F4-H5: o fiscal.
  + 'Cada nota fiscal em que a pessoa é destinatária (e cada uma que ela emitiu contra a empresa) e o XML dela são documentos fiscais: '
  + 'ficam sem nenhuma alteração pelo prazo da guarda fiscal (até 31/12 do 5º ano depois da autorização; LGPD art. 16, I). '
  + 'O XML e o PDF de cada nota saem sob pedido, pelo arquivo fiscal (a lista traz o identificador de cada arquivo). '
  // FIX-O11D: as ordens de serviço.
  + 'Ordens de serviço: os dados da OS, o aceite e a lista das fotos e do traço da assinatura (só a referência de cada arquivo, que sai sob pedido) '
  + 'ficam guardados por 5 anos depois do fechamento da OS (CDC art. 27; LGPD art. 7º, VI e art. 16), mesmo depois da anonimização, '
  + 'em que o aceite fica com o rótulo no lugar do nome; no fim do prazo o arquivo das fotos e do traço é apagado e a lista mostra quando. '
  + 'A trilha de auditoria aparece só como contagem.';

export function buildPartyPersonalDataExport(source: PartyPersonalDataSource, now: Date): PartyPersonalDataExport {
  const sales = source.sales.map((sale) => ({ ...sale }));
  const confirmedTotal = sales
    // F2-FIX9: status normalizado (caixa/espaço), como no anonimizador: cancelada não infla o total.
    .filter((sale) => sale.kind === 'venda' && !CANCELLED_SALE_STATUSES.has(sale.status.trim().toLowerCase()))
    .reduce((sum, sale) => sum + sale.totalCents, 0);
  const receivables = source.receivables.map((receivable) => ({ ...receivable }));
  return {
    format: PERSONAL_DATA_EXPORT_FORMAT,
    exportedAt: now.toISOString(),
    legalNotice: PERSONAL_DATA_EXPORT_NOTICE,
    subject: { ...source.party, roles: [...source.party.roles], tags: [...source.party.tags], document: source.party.document ? { ...source.party.document } : null },
    addresses: source.addresses.map((address) => ({ ...address })),
    contacts: source.contacts.map((contact) => ({ ...contact })),
    sales: { count: sales.length, totalCents: confirmedTotal, documents: sales },
    receivables: { count: receivables.length, openCount: receivables.filter((receivable) => isOpenReceivableStatus(receivable.status)).length, items: receivables },
    contracts: source.contracts.map((contract) => ({ ...contract })),
    opportunities: source.opportunities.map((opportunity) => ({ ...opportunity })),
    creditChecks: {
      count: source.creditChecks.length,
      items: source.creditChecks.map((check) => ({
        checkedAt: check.checkedAt,
        provider: check.provider,
        riskBand: check.riskBand,
        score: check.score,
        recommendation: check.recommendation,
        legalBasis: check.legalBasis,
      })),
    },
    importRows: { count: source.importRows },
    privacyRequests: source.privacyRequests.map((request) => ({ ...request })),
    auditEvents: { count: source.auditEvents },
    finance: structuredClone(source.finance ?? EMPTY_FINANCE_EXPORT) as ExportFinance,
    fiscal: structuredClone(source.fiscal ?? EMPTY_FISCAL_EXPORT) as ExportFiscal,
    serviceOrders: { count: (source.serviceOrders ?? []).length, items: structuredClone(source.serviceOrders ?? []) },
  };
}
