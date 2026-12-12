/**
 * F4-F1: dublês SINTETICOS das notas recebidas (sem rede, sem banco). Um emissor de distribuição falso no contrato da
 * porta `ReceivedDistributionClient` (páginas por cursor, XML completo por chave) e chaves de 44 posições com DV da A6
 * de FORNECEDORES sintéticos (nunca empresa real). O XML completo segue o leiaute (nfeProc/protNFe) com a marca
 * SIMULADOR-DZ23 (o recebido no simulador nunca vale como nota).
 */
import { accessKeyCheckDigit } from '../../shared/src/fiscal-keys.js';
import { ProviderError } from '../../api/src/fiscal/providers/index.js';
import { bytes, nfeProcXml } from './fiscal-archive-fakes.js';

import type { FiscalEnvironment, ProviderContext } from '../../api/src/fiscal/providers/index.js';
import type {
  ReceivedDistributionClient,
  ReceivedDistributionItem,
  ReceivedPage,
  ReceivedSource,
} from '../../api/src/fiscal/received/index.js';

/** Fornecedores SINTÉTICOS (CNPJ com DV válido de exemplo). */
export const FORNECEDOR_A = '11444777000161';
export const FORNECEDOR_B = '45997418000153';
/** Destinatários SINTÉTICOS: a matriz e a filial da empresa A do teste. */
export const MATRIZ_CNPJ = '12345678000195';
export const FILIAL_CNPJ = '12345678000276';

/** Chave 44 de NF-e (55) ou CT-e (57) emitida pelo fornecedor, com DV pela regra da A6. */
export function supplierKey(seq: number, model: '55' | '57' = '55', issuer = FORNECEDOR_A): string {
  const base = `522612${issuer}${model}001${String(seq).padStart(9, '0')}1${String(seq).padStart(8, '0')}`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

export function receivedItem(seq: number, overrides: Partial<ReceivedDistributionItem> = {}): ReceivedDistributionItem {
  return {
    model: 'nfe',
    accessKey: supplierKey(seq),
    nsu: String(100 + seq).padStart(15, '0'),
    issuerCnpj: FORNECEDOR_A,
    issuerName: 'Fornecedor SINTETICO Ltda',
    recipientCnpj: MATRIZ_CNPJ,
    issuedAt: '2026-12-08T12:00:00.000Z',
    totalCents: 10_000 * seq,
    providerStatus: 'autorizada',
    payloadKind: 'resumo',
    manifestation: null,
    manifestationDeadline: '2027-03-08',
    ...overrides,
  };
}

/** XML completo (nfeProc) do recebido, como o emissor entrega depois da ciência; simulador → marca e tpAmb 2. */
export function receivedXml(item: Pick<ReceivedDistributionItem, 'accessKey' | 'issuerCnpj'>, options: { simulated?: boolean } = {}): Uint8Array {
  return bytes(nfeProcXml({ key: item.accessKey, cnpj: item.issuerCnpj, simulated: options.simulated ?? true, tpAmb: '2' }));
}

/** Emissor de distribuição falso: páginas por cursor (null = início) e XML por chave. */
export class FakeReceivedClient implements ReceivedDistributionClient {
  readonly providerId = 'open_notas_br' as const;
  readonly pages = new Map<string, ReceivedPage>();
  readonly listCalls: Array<string | null> = [];
  readonly xmlCalls: string[] = [];
  readonly xml = new Map<string, Uint8Array | Error>();
  failList: Error | null = null;

  page(cursor: string | null, page: Partial<ReceivedPage> & { items: ReceivedDistributionItem[] }): this {
    this.pages.set(cursor ?? '', { nextCursor: null, gaps: 0, complete: true, ...page });
    return this;
  }

  async listReceivedPage(_ctx: ProviderContext, req: { cursor: string | null; limit: number }): Promise<ReceivedPage> {
    this.listCalls.push(req.cursor);
    if (this.failList) throw this.failList;
    const page = this.pages.get(req.cursor ?? '');
    return page ? structuredClone(page) : { items: [], nextCursor: null, gaps: 0, complete: true };
  }

  async downloadReceivedXml(_ctx: ProviderContext, req: { accessKey: string }): Promise<Uint8Array> {
    this.xmlCalls.push(req.accessKey);
    const value = this.xml.get(req.accessKey);
    if (value === undefined) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    if (value instanceof Error) throw value;
    return value;
  }
}

export function fakeReceivedSource(client: FakeReceivedClient, environment: FiscalEnvironment = 'simulacao', options: { unavailable?: boolean } = {}): ReceivedSource & { resolves: number } {
  const source = {
    resolves: 0,
    async resolve(scope: { tenantId: string; companyId: string }, establishment: { id: string; cnpj: string }) {
      source.resolves += 1;
      if (options.unavailable) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
      return {
        client, providerId: client.providerId, environment,
        context: { ...scope, establishmentId: establishment.id, emitterCnpj: establishment.cnpj, environment, credential: { apiKey: 'chave-SINTETICO-nao-real' } },
      };
    },
  };
  return source;
}
