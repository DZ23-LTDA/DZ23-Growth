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

import { createHash } from 'node:crypto';

import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { FiscalDocumentModel } from '../../../../shared/src/fiscal-document-models.js';

export type { ProviderHealth };
export type { FiscalDocumentModel };

/** Provedores fiscais conhecidos. O simulador não é um provedor: é o modo `simulacao` do adaptador. */
export const FISCAL_PROVIDER_IDS = ['focus_nfe', 'open_notas_br'] as const;
export type FiscalProviderId = (typeof FISCAL_PROVIDER_IDS)[number];

export const FISCAL_ENVIRONMENTS = ['simulacao', 'homologacao', 'producao'] as const;
export type FiscalEnvironment = (typeof FISCAL_ENVIRONMENTS)[number];

export const FISCAL_AUTHORITIES = ['sefaz', 'prefeitura', 'sefin_nacional', 'simulador'] as const;
export type FiscalAuthority = (typeof FISCAL_AUTHORITIES)[number];

/**
 * F4-D1b (DEC-69): modelos emitidos pela porta = os modelos COM motor do catálogo único
 * (`backend/shared/src/fiscal-document-models.ts`). NF3e, NFAg, BP-e e GTV-e ficam fora ("sem motor", M7).
 */
export type DocumentKind = Exclude<FiscalDocumentModel, 'nf3e' | 'nfag' | 'bpe' | 'gtve'>;
export const DOCUMENT_KINDS = [
  'nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas',
] as const satisfies readonly DocumentKind[];

export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === 'string' && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

/** Eventos dos modelos (ONB-041; códigos e prazos de cada manual ficam na E1/E2/M1/M3/F2). */
export const PROVIDER_EVENT_KINDS = [
  'cancelamento', 'carta_correcao', 'epec', 'encerramento', 'inclusao_condutor', 'inclusao_dfe', 'pagamento_operacao',
  'comprovante_entrega', 'cancelamento_comprovante_entrega', 'informacoes_gtv', 'desacordo', 'cancelamento_desacordo',
  'manifestacao', 'rtc',
] as const;
export type ProviderEventKind = (typeof PROVIDER_EVENT_KINDS)[number];

/** O que o provedor faz em cada modelo (lido de `/v2/capacidades` no `open_notas_br`; fixo na Focus). */
export interface ModelCapabilities {
  events: ProviderEventKind[];
  /** Inutilização: `until` = último dia (AAAA-MM-DD) pelo cronograma da fonte; null = o provedor não informou. */
  voidNumbers: { available: boolean; until: string | null };
  received: boolean;
  contingency: Array<'svc' | 'epec' | 'offline'>;
  pdf: boolean;
  /**
   * F4-FOCUS-PONTE: eventos do modelo que ESTE provedor não faz, com o motivo (sem referência oficial, fica fora). Quem
   * chama mostra o motivo; ausente = nada a explicar.
   */
  unavailableEvents?: Partial<Record<ProviderEventKind, string>>;
  /**
   * F4-E4: finalidades além da normal que o provedor emite NESTE modelo (NF-e: devolução = finNFe 4, complementar = finNFe 2,
   * com a nota referenciada). Ausente = nenhuma.
   */
  finalities?: ProviderFinality[];
  /** F4-E4: finalidade que o provedor não emite neste modelo, com o motivo para a tela. */
  unavailableFinalities?: Partial<Record<ProviderFinality, string>>;
}

/** F4-E4: finalidades de emissão além da normal (MOC 7.0 Anexo I, campo B25 finNFe). */
export const PROVIDER_FINALITIES = ['devolucao', 'complementar'] as const;
export type ProviderFinality = (typeof PROVIDER_FINALITIES)[number];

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
  /** F4-D1b: capacidade por modelo; todo modelo de `documentTypes` tem a sua linha (e só eles). */
  byModel: Partial<Record<DocumentKind, ModelCapabilities>>;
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
  /**
   * F4-FOCUS-PONTE: registros do emitente que o provedor exige no corpo e que o DZ23 só guarda cifrados na conexão (nunca
   * em tabela comum). Hoje: o RNTRC (8 dígitos, ANTT) do CT-e/MDF-e pela Focus; o `open_notas_br` guarda no cofre dele.
   */
  registrations?: Readonly<{ rntrc?: string }>;
  /**
   * F4-FIX-DS-D (item 7): identidade da conexão/credencial usada (não é segredo; nunca vai ao provedor). A nota guarda a do
   * envio; o "não encontrado" da consulta só vale com a MESMA identidade (outra conta não conhece a nota).
   */
  connectionRef?: string;
}

/** Contexto de toda chamada: quem é a empresa, em que ambiente e com qual credencial. */
export interface ProviderContext {
  tenantId: string;
  companyId: string;
  /** Estabelecimento emitente (A3); obrigatório na emissão, opcional em consultas de saúde. */
  establishmentId?: string;
  /** CNPJ do emitente (14 posições; alfanumérico quando a NT oficial da chave for aplicada). */
  emitterCnpj: string;
  /** R27-B0: UF do estabelecimento emitente (o open_notas_br a exige na inutilização). */
  emitterUf?: string;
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
  /** Data de processamento da autoridade (NFS-e Nacional: prova `chave50_dhproc`), quando o provedor a informa fora do bloco `prova`. */
  processedAt?: string;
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
  /**
   * FIX-CODEX-O6 (C8): bytes do XML do evento quando o adaptador o leu para tirar a prova (o emissor só o entrega na resposta
   * do próprio pedido). Quem registra o evento guarda estes bytes no arquivo fiscal, ligados à nota e ao evento.
   */
  xml?: Uint8Array;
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
  /**
   * `replacesReference` (F4-D5, PEND-51, ONB-021): referência da tentativa anterior que esta tentativa substitui (a D4
   * manda na tentativa 2 em diante). O `open_notas_br` v2 envia como `substitui_referencia`; a Focus ignora (não tem o
   * conceito: cada referência é uma nota).
   */
  issue(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; document: ProviderDocument; replacesReference?: string | null },
  ): Promise<ProviderOutcome>;
  consult(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<ProviderOutcome>;
  /**
   * FIX-O21 (V1): `eventKey` = a chave do evento deste pedido (`cancellationEventKey`), mandada ao emissor como chave de
   * idempotência do evento; a reconsulta só aceita a recusa que trouxer essa chave. A Focus ignora (lá a recusa só chega na resposta
   * do próprio pedido).
   */
  cancel(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; justification: string; eventKey?: string },
  ): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }>;
  /**
   * F4-FIX-O16 (I-3): a situação do EVENTO de cancelamento da nota, perguntada pela reconsulta da nota em `cancelamento_pendente`
   * quando a consulta do DOCUMENTO ainda diz "autorizada". Só `rejeitado` explícito devolve a nota a autorizada (e limpa o pedido);
   * `null` = o emissor não tem evento de cancelamento desta nota (ou não informa): a nota fica pendente. Opcional: o emissor que
   * não lista eventos (a Focus NFe) não implementa — lá a recusa explícita chega só na resposta do próprio pedido.
   * FIX-O21 (V1): a recusa só vale se for DO PEDIDO ATUAL (`eventKey`); recusa de pedido antigo, sem a chave na lista ou leitura
   * sem `eventKey` não diz nada (a nota fica pendente até o alerta de 72 h). O registrado vale de qualquer pedido.
   */
  cancellationEvent?(ctx: ProviderContext, req: { type: DocumentKind; reference: string; eventKey?: string }): Promise<ProviderEventOutcome | null>;
  correctionLetter(ctx: ProviderContext, req: { reference: string; text: string }): Promise<ProviderEventOutcome>;
  voidNumbers(
    ctx: ProviderContext,
    /**
     * `requestKey`: identidade do PEDIDO (a linha gravada). Repetir o mesmo pedido leva a mesma; um pedido novo da mesma faixa (o anterior foi
     * recusado e a faixa ficou livre) leva outra: o `open_notas_br` guarda para sempre a resposta de cada referência.
     */
    req: { model: '55' | '65'; series: string; from: number; to: number; justification: string; requestKey?: string },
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
  /**
   * F4-D1b: evento do modelo (encerramento e inclusão de condutor do MDF-e, comprovante de entrega do CT-e...). Só o
   * adaptador que faz o evento implementa; quem chama confere `capabilities().byModel[type].events` antes.
   */
  registerEvent?(
    ctx: ProviderContext,
    req: {
      type: DocumentKind;
      reference: string;
      kind: ProviderEventKind;
      idempotencyKey: string;
      data: Readonly<Record<string, unknown>>;
    },
  ): Promise<ProviderEventOutcome>;
  /** F4-D1b: MDF-e autorizados e ainda não encerrados do CNPJ (alerta de manifesto aberto, M3). */
  listOpenManifests?(ctx: ProviderContext, req: { cnpj: string }): Promise<Array<{ reference: string; accessKey: string; issuedAt: string }>>;
  /**
   * F4-D5 (junção da D6, ONB-072): envia o certificado A1 ao cofre do emissor. O PFX e a senha atravessam só a memória
   * até o provedor (nunca log, erro ou resposta); volta só o que o provedor diz ter guardado (impressão digital, CNPJ,
   * id). Só o adaptador que recebe certificado implementa; sem o método, quem chama responde "aguardando credencial".
   */
  uploadCertificate?(ctx: ProviderContext, req: ProviderCertificateUpload): Promise<ProviderCertificateReceipt>;
  /**
   * F4-D5 (junção da D6, ONB-073): CSC da NFC-e como credencial SÓ DE ESCRITA no emissor. Só o adaptador cujo contrato
   * publicou a rota implementa (o `open_notas_br` ainda não publicou: o CSC fica só no cofre do DZ23).
   */
  setNfceCsc?(ctx: ProviderContext, req: { uf: string | null; cscId: string; csc: string }): Promise<void>;
  /**
   * F4-PEND-SRV (item 1): apaga o A1 do cofre do emissor. `removed: true` só com a confirmação do emissor. Só o adaptador
   * cujo contrato tem a rota implementa (open_notas_br: `DELETE /v1/me/certificados/{id}`; a Focus não tem rota que apague
   * só o certificado — sem o método, a remoção é recusada com CERTIFICATE_REMOVAL_UNAVAILABLE).
   */
  removeCertificate?(ctx: ProviderContext, req: { providerCertificateRef: string | null; sha256Fingerprint: string }): Promise<{ removed: boolean }>;
}

export interface ProviderCertificateUpload {
  /** Apelido no emissor (sem dado do arquivo). */
  alias: string;
  pfx: Uint8Array;
  password: string;
  /** Impressão digital SHA-256 (hex) que o DZ23 leu do arquivo; pública. */
  sha256Fingerprint: string;
}

export interface ProviderCertificateReceipt {
  providerCertificateRef: string | null;
  /** Impressão digital que o provedor diz ter guardado (`null` = não informou). */
  sha256Fingerprint: string | null;
  cnpj: string | null;
}

/**
 * FIX-O21 (V1): a chave do evento de cancelamento de um pedido, reconstruível da nota sem coluna nova: o `cancelRequestHash` (nota +
 * justificativa) e o instante em que ESTE pedido entrou em `cancelamento_pendente` (`pendingSince`, gravado na transição e mantido
 * enquanto a nota fica pendente). O mesmo pedido (repetir o clique, reconsultas) usa a mesma chave; um pedido NOVO depois de uma
 * recusa — mesmo com a mesma justificativa — entra de novo em pendente com outro instante e ganha outra chave (a recusa antiga na
 * lista do emissor não casa com ele, e o emissor não devolve a recusa antiga por idempotência). Sem o instante, sem chave.
 */
export function cancellationEventKey(cancelRequestHash: string, pendingSince: string | null | undefined): string | undefined {
  const at = typeof pendingSince === 'string' ? Date.parse(pendingSince) : Number.NaN;
  if (!Number.isFinite(at)) return undefined;
  return `canc-${createHash('sha256').update(`${cancelRequestHash}\u0000${at}`, 'utf8').digest('hex').slice(0, 32)}`;
}
