/**
 * F4-D1: porta de provedor fiscal v2 (`FiscalProviderClientV2`). Substitui, a partir da D4, a porta antiga
 * `FiscalProviderClient` de `fiscal-focus/fiscal-focus.types.ts` (só issue/consult/cancel, status cru do
 * provedor e fallback `'accepted'`). Adaptadores: Focus NFe (D2) e `open_notas_br` (D3), cada um com
 * simulador local no mesmo contrato HTTP; a escolha do provedor fica em `registry.ts` (junção D2/D3).
 *
 * Regras que a porta fixa (REQ-F4-031, REQ-F4-032):
 *  - o estado da nota é sempre um `CanonicalFiscalStatus`, calculado por `mapProviderStatus`
 *    (status-mapping.ts); "autorizada" só com prova vinda do provedor (status explícito + protocolo +
 *    chave válida, ou número + código de verificação na NFS-e);
 *  - todo resultado diz o ambiente (`simulacao`/`homologacao`/`producao`) e a autoridade; simulação é
 *    sempre da autoridade `simulador` e nunca tem valor fiscal (`isLegallyValid`);
 *  - nenhum método devolve segredo; `raw` é o corpo do provedor já sanitizado (sem token, senha,
 *    certificado); `verifyWebhook` só diz "consulte a referência X": o DZ23 nunca confia no corpo do aviso.
 *
 * Tipos locais que a A6 (`backend/shared/src`, fiscal) pode publicar depois: `DocumentKind`,
 * `ManifestKind` e `ReceivedSummary`. Quando a A6 entregar, este arquivo passa a reexportar de lá
 * (junção anotada no relatório da D1).
 */

import type { ProviderHealth } from '../../integrations/provider-health.types.js';

export type { ProviderHealth };

/** Provedores fiscais conhecidos. O simulador não é um provedor: é o modo `simulacao` do adaptador. */
export const FISCAL_PROVIDER_IDS = ['focus_nfe', 'open_notas_br'] as const;
export type FiscalProviderId = (typeof FISCAL_PROVIDER_IDS)[number];

export const FISCAL_ENVIRONMENTS = ['simulacao', 'homologacao', 'producao'] as const;
export type FiscalEnvironment = (typeof FISCAL_ENVIRONMENTS)[number];

export const FISCAL_AUTHORITIES = ['sefaz', 'prefeitura', 'sefin_nacional', 'simulador'] as const;
export type FiscalAuthority = (typeof FISCAL_AUTHORITIES)[number];

/** Modelos emitidos pela porta na F4. CT-e e MDF-e ficam na F10 (DEC-62). */
export const DOCUMENT_KINDS = ['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const CANONICAL_FISCAL_STATUSES = [
  'rascunho',
  'enviando',
  'processando',
  'autorizada',
  'rejeitada',
  'denegada',
  'cancelamento_pendente',
  'cancelada',
  'erro_envio',
  'situacao_incerta',
  'em_contingencia',
] as const;
export type CanonicalFiscalStatus = (typeof CANONICAL_FISCAL_STATUSES)[number];

/** Manifestação do destinatário (NT 2020.001; tipos da API de manifestação da Focus). */
export const MANIFEST_KINDS = ['ciencia', 'confirmacao', 'desconhecimento', 'nao_realizada'] as const;
export type ManifestKind = (typeof MANIFEST_KINDS)[number];

export interface ProviderCapabilities {
  documentTypes: DocumentKind[];
  cancel: boolean;
  correctionLetter: boolean;
  voidNumbers: boolean;
  manifest: boolean;
  receivedDistribution: boolean;
  contingency: 'nenhuma' | 'automatica_do_provedor' | 'manual';
  webhook: boolean;
}

/**
 * Credencial do provedor, decifrada de `integration_connections` só para a chamada. Atravessa a memória
 * do backend até o provedor e nunca é gravada, registrada em log, auditoria ou resposta.
 */
export interface ProviderCredential {
  /** Token da API do provedor. */
  apiKey: string;
  /** URL base; o simulador só aceita loopback e nunca em produção (validado no registro). */
  baseUrl?: string;
  /** Id da empresa no provedor, quando o provedor exige. */
  providerCompanyId?: string;
}

/** Contexto de toda chamada: quem é a empresa, em que ambiente e com qual credencial. */
export interface ProviderContext {
  tenantId: string;
  companyId: string;
  /** Estabelecimento emitente (A3); obrigatório na emissão, opcional em consultas de saúde. */
  establishmentId?: string;
  /** CNPJ do emitente (14 posições; alfanumérico quando a NT oficial da chave for aplicada). */
  emitterCnpj: string;
  environment: FiscalEnvironment;
  credential: ProviderCredential;
  requestId?: string;
}

/** Documento já montado no servidor (D4) no formato do provedor. Nunca vem do navegador. */
export type ProviderDocument = Readonly<Record<string, unknown>>;

export interface ProviderRejection {
  code: string;
  message: string;
}

export interface ProviderOutcome {
  status: CanonicalFiscalStatus;
  /** Status cru do provedor, guardado como texto (inclusive o não documentado). */
  providerStatus: string;
  httpStatus: number;
  authority: FiscalAuthority;
  environment: FiscalEnvironment;
  accessKey?: string;
  number?: string;
  series?: string;
  verificationCode?: string;
  protocol?: string;
  authorizedAt?: string;
  rejection?: ProviderRejection;
  /** Corpo do provedor sanitizado (sem segredo). */
  raw: Record<string, unknown>;
}

export interface ProviderEventOutcome {
  status: 'registrado' | 'rejeitado' | 'processando' | 'situacao_incerta';
  protocol?: string;
  sequence?: number;
  registeredAt?: string;
  rejection?: ProviderRejection;
  raw: Record<string, unknown>;
}

/** Resumo de documento recebido (distribuição DF-e), sem o XML. */
export interface ReceivedSummary {
  accessKey: string;
  issuerCnpj: string;
  issuerName: string | null;
  issuedAt: string | null;
  totalCents: number | null;
  status: 'autorizada' | 'cancelada' | 'denegada' | 'desconhecida';
  manifestation: ManifestKind | null;
  /** Versão do registro no provedor (para retomar a distribuição sem perder item). */
  providerVersion: string | null;
}

/** O aviso do provedor só aponta a referência; o estado vem sempre de uma reconsulta. */
export interface ProviderWebhookNotice {
  reference: string;
  type: DocumentKind | null;
  /** Id do aviso no provedor, quando houver (para descartar repetido). */
  noticeId: string | null;
}

export interface FiscalProviderClientV2 {
  readonly id: FiscalProviderId;
  capabilities(): ProviderCapabilities;
  issue(ctx: ProviderContext, req: { type: DocumentKind; reference: string; document: ProviderDocument }): Promise<ProviderOutcome>;
  consult(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<ProviderOutcome>;
  cancel(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; justification: string },
  ): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }>;
  correctionLetter(ctx: ProviderContext, req: { reference: string; text: string }): Promise<ProviderEventOutcome>;
  voidNumbers(
    ctx: ProviderContext,
    req: { model: '55' | '65'; series: string; from: number; to: number; justification: string },
  ): Promise<ProviderEventOutcome>;
  downloadXml(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; event?: { kind: string; sequence: number } },
  ): Promise<Uint8Array>;
  downloadPdf(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Uint8Array>;
  listReceived(ctx: ProviderContext, req: { cnpj: string; cursor: string | null }): Promise<{ items: ReceivedSummary[]; nextCursor: string | null }>;
  manifest(ctx: ProviderContext, req: { accessKey: string; kind: ManifestKind; justification?: string }): Promise<ProviderEventOutcome>;
  /** Autenticação inválida → ProviderError; nunca devolve estado da nota, só a referência a reconsultar. */
  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): ProviderWebhookNotice;
  /** Nunca emite, nunca consulta dado de cliente, nunca gera custo; nunca lança. */
  healthCheck(ctx: ProviderContext): Promise<ProviderHealth>;
}
