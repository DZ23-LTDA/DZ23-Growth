import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { EncryptedCredentialEnvelope } from '../../integration-connections/index.js';
import type { FiscalProviderId } from '../providers/index.js';
import type { CertificateChainStatus } from './pfx-metadata.js';

/**
 * F4-D6: armazenamento dos metadados do certificado A1, dos alertas de vencimento e dos segredos fiscais por
 * estabelecimento (migração 20261210000560). Postgres (dz23_app no escopo da empresa, RLS) ou memória (testes).
 *
 *   public.fiscal_certificates              só inserção; o "atual" de um estabelecimento é o último enviado
 *   public.fiscal_certificate_expiry_alerts só inserção; um por (certificado, 30/15/7/1 dias)
 *   public.fiscal_establishment_secrets     um por (estabelecimento, tipo); só o envelope cifrado muda
 *   public.fiscal_audit_events              cada chamada ao provedor (sem payload nem credencial)
 *
 * NUNCA há coluna para a senha, o arquivo do certificado ou o CSC em claro.
 */

export type CertificateScope = { tenantId: string; companyId: string };

export type CertificateEstablishmentRef = { id: string; name: string; cnpj: string; uf: string | null; active: boolean };

export type CertificateRow = {
  id: string;
  tenantId: string;
  companyId: string;
  establishmentId: string;
  providerId: FiscalProviderId;
  providerCertificateRef: string | null;
  cnpj: string;
  subject: string;
  issuer: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  sha256Fingerprint: string;
  chainStatus: CertificateChainStatus;
  chainLength: number;
  rootSubject: string | null;
  requestSha256: string;
  createdAt: string;
  createdBy: string;
};

export type NewCertificateRow = Omit<CertificateRow, 'tenantId' | 'companyId'>;

export const CERTIFICATE_EXPIRY_THRESHOLDS = Object.freeze([30, 15, 7, 1] as const);
export type CertificateExpiryThreshold = (typeof CERTIFICATE_EXPIRY_THRESHOLDS)[number];

export type ExpiryAlertRow = {
  id: string;
  tenantId: string;
  companyId: string;
  certificateId: string;
  establishmentId: string;
  thresholdDays: CertificateExpiryThreshold;
  notAfter: string;
  createdAt: string;
  createdBy: string;
};

export type NewExpiryAlertRow = Omit<ExpiryAlertRow, 'id' | 'tenantId' | 'companyId'>;

export type EstablishmentSecretKind = 'nfce_csc';

export type EstablishmentSecretRow = {
  id: string;
  tenantId: string;
  companyId: string;
  establishmentId: string;
  kind: EstablishmentSecretKind;
  /** Identificador público do segredo (o idToken do CSC, impresso no QR Code da NFC-e). */
  publicRef: string;
  credentialEnvelope: EncryptedCredentialEnvelope;
  keyId: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
};

export type NewEstablishmentSecretRow = Pick<EstablishmentSecretRow, 'id' | 'establishmentId' | 'kind' | 'publicRef' | 'credentialEnvelope' | 'keyId'> & {
  at: string;
  actorId: string;
};

export type ProviderCallRecord = {
  actorId: string;
  requestId: string | null;
  providerId: FiscalProviderId;
  reference: string;
  /** F4-PEND-SRV (item 2): certificate_remove exige a migração 20261210001380 (CHECK de fiscal_audit_events). */
  operation: 'certificate_upload' | 'certificate_remove';
  outcome: 'success' | 'failure';
  errorCode: string | null;
  occurredAt: string;
};

/** F4-H2 (I5): o que impede remover o certificado agora (nota que pode estar no emissor; emissão automática ligada). */
export type CertificateRemovalBlockers = { pendingDocuments: number; autoIssueEnabled: boolean };

/** F4-H2 (I5): remoção do certificado (só-inserção, `public.fiscal_certificate_removals`, migração 20261210001360). */
export type CertificateRemovalRow = { certificateId: string; establishmentId: string; reason: string; removedBy: string; removedAt: string };

/**
 * F4-FIX-O8 (item 7): intenção de remover (só-inserção, `public.fiscal_certificate_removal_intents`, migração
 * 20261210001410), gravada ANTES de o emissor apagar o arquivo. Sem a conclusão (`fiscal_certificate_removals`) a remoção
 * está PENDENTE: a emissão do estabelecimento falha fechada até concluir.
 */
export type CertificateRemovalIntentRow = { certificateId: string; establishmentId: string; reason: string; requestedBy: string; requestedAt: string };

/**
 * Situação do último certificado do estabelecimento: nenhum enviado, atual, remoção pedida e não concluída
 * (`removal_pending`, F4-FIX-O8 item 7) ou removido (sem outro depois).
 */
export type CertificateState = 'none' | 'active' | 'removal_pending' | 'removed';

export interface CertificateStore<Tx = unknown> {
  transaction<T>(scope: CertificateScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  findEstablishment(tx: Tx, scope: CertificateScope, id: string): Promise<CertificateEstablishmentRef | null>;
  findCertificate(tx: Tx, scope: CertificateScope, id: string): Promise<CertificateRow | null>;
  /** O último enviado do estabelecimento; `null` sem certificado ou quando o último foi REMOVIDO (F4-H2). */
  currentCertificate(tx: Tx, scope: CertificateScope, establishmentId: string): Promise<CertificateRow | null>;
  /** O atual de cada estabelecimento da empresa (rotina de vencimento), sem os removidos. */
  currentCertificates(tx: Tx, scope: CertificateScope): Promise<CertificateRow[]>;
  certificateState(tx: Tx, scope: CertificateScope, establishmentId: string): Promise<CertificateState>;
  removalBlockers(tx: Tx, scope: CertificateScope, establishmentId: string): Promise<CertificateRemovalBlockers>;
  /** F4-FIX-O8 (item 7): a intenção de remover este certificado, se gravada. */
  findRemovalIntent(tx: Tx, scope: CertificateScope, certificateId: string): Promise<CertificateRemovalIntentRow | null>;
  /** F4-FIX-O8 (item 7): grava a intenção (uma por certificado); repetida, devolve a que já estava gravada. */
  insertRemovalIntent(tx: Tx, scope: CertificateScope, row: Omit<CertificateRemovalIntentRow, 'requestedAt'>): Promise<CertificateRemovalIntentRow>;
  /** `null` quando a remoção deste certificado já estava gravada (repetição). */
  insertRemoval(tx: Tx, scope: CertificateScope, row: Omit<CertificateRemovalRow, 'removedAt'>): Promise<CertificateRemovalRow | null>;
  insertCertificate(tx: Tx, scope: CertificateScope, row: NewCertificateRow): Promise<CertificateRow>;
  listAlerts(tx: Tx, scope: CertificateScope, certificateId: string): Promise<ExpiryAlertRow[]>;
  /** `false` quando o alerta deste limiar já existe (uma vez cada). */
  insertAlert(tx: Tx, scope: CertificateScope, alert: NewExpiryAlertRow): Promise<boolean>;
  findSecret(tx: Tx, scope: CertificateScope, establishmentId: string, kind: EstablishmentSecretKind): Promise<EstablishmentSecretRow | null>;
  upsertSecret(tx: Tx, scope: CertificateScope, row: NewEstablishmentSecretRow): Promise<EstablishmentSecretRow>;
  recordProviderCall(tx: Tx, scope: CertificateScope, call: ProviderCallRecord): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isCertificateUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type CertificateDbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; provider_id: string; provider_certificate_ref: string | null;
  cnpj: string; subject: string; issuer: string; serial_number: string; not_before: Date | string; not_after: Date | string;
  sha256_fingerprint: string; chain_status: string; chain_length: number; root_subject: string | null; request_sha256: string;
  created_at: Date | string; created_by: string;
};

const CERTIFICATE_SELECT = sql`SELECT id::text AS id, tenant_id, company_id, establishment_id::text AS establishment_id, provider_id,
  provider_certificate_ref, cnpj, subject, issuer, serial_number, not_before, not_after, sha256_fingerprint, chain_status, chain_length,
  root_subject, request_sha256, created_at, created_by FROM public.fiscal_certificates`;

function certificateOf(row: CertificateDbRow): CertificateRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, providerId: row.provider_id as FiscalProviderId,
    providerCertificateRef: row.provider_certificate_ref, cnpj: row.cnpj, subject: row.subject, issuer: row.issuer, serialNumber: row.serial_number,
    notBefore: iso(row.not_before), notAfter: iso(row.not_after), sha256Fingerprint: row.sha256_fingerprint,
    chainStatus: row.chain_status as CertificateChainStatus, chainLength: Number(row.chain_length), rootSubject: row.root_subject,
    requestSha256: row.request_sha256, createdAt: iso(row.created_at), createdBy: row.created_by,
  };
}

type AlertDbRow = {
  id: string; tenant_id: string; company_id: string; certificate_id: string; establishment_id: string; threshold_days: number;
  not_after: Date | string; created_at: Date | string; created_by: string;
};

function alertOf(row: AlertDbRow): ExpiryAlertRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, certificateId: row.certificate_id, establishmentId: row.establishment_id,
    thresholdDays: Number(row.threshold_days) as CertificateExpiryThreshold, notAfter: iso(row.not_after), createdAt: iso(row.created_at), createdBy: row.created_by,
  };
}

type SecretDbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; kind: string; public_ref: string;
  credential_envelope: EncryptedCredentialEnvelope; key_id: string; created_at: Date | string; updated_at: Date | string; created_by: string; updated_by: string;
};

function secretOf(row: SecretDbRow): EstablishmentSecretRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, kind: row.kind as EstablishmentSecretKind,
    publicRef: row.public_ref, credentialEnvelope: row.credential_envelope, keyId: row.key_id, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    createdBy: row.created_by, updatedBy: row.updated_by,
  };
}

type RemovalIntentDbRow = { certificate_id: string; establishment_id: string; reason: string; requested_by: string; requested_at: Date | string };

function removalIntentOf(row: RemovalIntentDbRow): CertificateRemovalIntentRow {
  return { certificateId: row.certificate_id, establishmentId: row.establishment_id, reason: row.reason, requestedBy: row.requested_by, requestedAt: iso(row.requested_at) };
}

const SECRET_SELECT = sql`SELECT id::text AS id, tenant_id, company_id, establishment_id::text AS establishment_id, kind, public_ref,
  credential_envelope, key_id, created_at, updated_at, created_by, updated_by FROM public.fiscal_establishment_secrets`;

export class PostgresCertificateStore implements CertificateStore<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  transaction<T>(scope: CertificateScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope(scope, work);
  }

  auditTransaction(tx: DatabaseTransaction): DatabaseTransaction {
    return tx;
  }

  async findEstablishment(tx: DatabaseTransaction, scope: CertificateScope, id: string): Promise<CertificateEstablishmentRef | null> {
    if (!isCertificateUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT id::text AS id, name, cnpj, uf, active FROM public.company_establishments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid`);
    const row = result.rows[0] as { id: string; name: string; cnpj: string; uf: string | null; active: boolean } | undefined;
    return row ? { id: row.id, name: row.name, cnpj: row.cnpj, uf: row.uf, active: row.active } : null;
  }

  async findCertificate(tx: DatabaseTransaction, scope: CertificateScope, id: string): Promise<CertificateRow | null> {
    if (!isCertificateUuid(id)) return null;
    const result = await tx.execute(sql`${CERTIFICATE_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid`);
    const row = result.rows[0] as CertificateDbRow | undefined;
    return row ? certificateOf(row) : null;
  }

  async currentCertificate(tx: DatabaseTransaction, scope: CertificateScope, establishmentId: string): Promise<CertificateRow | null> {
    if (!isCertificateUuid(establishmentId)) return null;
    const result = await tx.execute(sql`${CERTIFICATE_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND establishment_id = ${establishmentId.toLowerCase()}::uuid
      ORDER BY created_at DESC, id DESC LIMIT 1`);
    const row = result.rows[0] as CertificateDbRow | undefined;
    if (!row || await this.isRemoved(tx, scope, row.id)) return null;
    return certificateOf(row);
  }

  async currentCertificates(tx: DatabaseTransaction, scope: CertificateScope): Promise<CertificateRow[]> {
    const result = await tx.execute(sql`SELECT * FROM (
        SELECT DISTINCT ON (establishment_id) id::text AS id, tenant_id, company_id, establishment_id::text AS establishment_id, provider_id,
               provider_certificate_ref, cnpj, subject, issuer, serial_number, not_before, not_after, sha256_fingerprint, chain_status,
               chain_length, root_subject, request_sha256, created_at, created_by
          FROM public.fiscal_certificates
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
         ORDER BY establishment_id, created_at DESC, id DESC) AS latest
      WHERE NOT EXISTS (SELECT 1 FROM public.fiscal_certificate_removals AS r
                         WHERE r.tenant_id = latest.tenant_id AND r.company_id = latest.company_id AND r.certificate_id = latest.id::uuid)
      ORDER BY not_after, id`);
    return (result.rows as CertificateDbRow[]).map(certificateOf);
  }

  private async isRemoved(tx: DatabaseTransaction, scope: CertificateScope, certificateId: string): Promise<boolean> {
    const result = await tx.execute(sql`SELECT 1 FROM public.fiscal_certificate_removals
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND certificate_id = ${certificateId}::uuid`);
    return result.rows.length > 0;
  }

  async certificateState(tx: DatabaseTransaction, scope: CertificateScope, establishmentId: string): Promise<CertificateState> {
    if (!isCertificateUuid(establishmentId)) return 'none';
    const result = await tx.execute(sql`SELECT id::text AS id FROM public.fiscal_certificates
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND establishment_id = ${establishmentId.toLowerCase()}::uuid
      ORDER BY created_at DESC, id DESC LIMIT 1`);
    const row = result.rows[0] as { id: string } | undefined;
    if (!row) return 'none';
    if (await this.isRemoved(tx, scope, row.id)) return 'removed';
    return (await this.findRemovalIntent(tx, scope, row.id)) ? 'removal_pending' : 'active';
  }

  async findRemovalIntent(tx: DatabaseTransaction, scope: CertificateScope, certificateId: string): Promise<CertificateRemovalIntentRow | null> {
    if (!isCertificateUuid(certificateId)) return null;
    const result = await tx.execute(sql`
      SELECT certificate_id::text AS certificate_id, establishment_id::text AS establishment_id, reason, requested_by, requested_at
        FROM public.fiscal_certificate_removal_intents
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND certificate_id = ${certificateId.toLowerCase()}::uuid`);
    const row = result.rows[0] as RemovalIntentDbRow | undefined;
    return row ? removalIntentOf(row) : null;
  }

  async insertRemovalIntent(
    tx: DatabaseTransaction, scope: CertificateScope, row: Omit<CertificateRemovalIntentRow, 'requestedAt'>,
  ): Promise<CertificateRemovalIntentRow> {
    await tx.execute(sql`
      INSERT INTO public.fiscal_certificate_removal_intents (tenant_id, company_id, certificate_id, establishment_id, reason, requested_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.certificateId}::uuid, ${row.establishmentId}::uuid, ${row.reason}, ${row.requestedBy})
      ON CONFLICT (tenant_id, company_id, certificate_id) DO NOTHING`);
    const saved = await this.findRemovalIntent(tx, scope, row.certificateId);
    if (!saved) throw new Error('FISCAL_CERTIFICATE_REMOVAL_INTENT_NOT_VISIBLE');
    return saved;
  }

  async removalBlockers(tx: DatabaseTransaction, scope: CertificateScope, establishmentId: string): Promise<CertificateRemovalBlockers> {
    // Nota que PODE estar no emissor (enviando, processando, incerta, contingência, cancelamento pedido) e a emissão automática.
    const result = await tx.execute(sql`SELECT
        (SELECT pg_catalog.count(*)::int FROM public.fiscal_documents AS d
          WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.establishment_id = ${establishmentId}::uuid
            AND d.model_version = 2
            AND d.canonical_status IN ('enviando', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente')) AS pending_documents,
        EXISTS (SELECT 1 FROM public.fiscal_auto_issue_settings AS s
          WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.company_id = ${scope.companyId}::uuid AND s.establishment_id = ${establishmentId}::uuid
            AND s.enabled) AS auto_issue_enabled`);
    const row = result.rows[0] as { pending_documents: number; auto_issue_enabled: boolean };
    return { pendingDocuments: Number(row.pending_documents), autoIssueEnabled: row.auto_issue_enabled === true };
  }

  async insertRemoval(tx: DatabaseTransaction, scope: CertificateScope, row: Omit<CertificateRemovalRow, 'removedAt'>): Promise<CertificateRemovalRow | null> {
    const result = await tx.execute(sql`
      INSERT INTO public.fiscal_certificate_removals (tenant_id, company_id, certificate_id, establishment_id, reason, removed_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.certificateId}::uuid, ${row.establishmentId}::uuid, ${row.reason}, ${row.removedBy})
      ON CONFLICT (tenant_id, company_id, certificate_id) DO NOTHING
      RETURNING certificate_id::text AS certificate_id, establishment_id::text AS establishment_id, reason, removed_by, removed_at`);
    const saved = result.rows[0] as { certificate_id: string; establishment_id: string; reason: string; removed_by: string; removed_at: Date | string } | undefined;
    return saved
      ? { certificateId: saved.certificate_id, establishmentId: saved.establishment_id, reason: saved.reason, removedBy: saved.removed_by, removedAt: iso(saved.removed_at) }
      : null;
  }

  async insertCertificate(tx: DatabaseTransaction, scope: CertificateScope, row: NewCertificateRow): Promise<CertificateRow> {
    await tx.execute(sql`
      INSERT INTO public.fiscal_certificates (id, tenant_id, company_id, establishment_id, provider_id, provider_certificate_ref, cnpj, subject,
        issuer, serial_number, not_before, not_after, sha256_fingerprint, chain_status, chain_length, root_subject, request_sha256, created_at, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.establishmentId}::uuid, ${row.providerId}, ${row.providerCertificateRef},
        ${row.cnpj}, ${row.subject}, ${row.issuer}, ${row.serialNumber}, ${row.notBefore}::timestamptz, ${row.notAfter}::timestamptz,
        ${row.sha256Fingerprint}, ${row.chainStatus}, ${row.chainLength}, ${row.rootSubject}, ${row.requestSha256}, ${row.createdAt}::timestamptz,
        ${row.createdBy})`);
    const created = await this.findCertificate(tx, scope, row.id);
    if (!created) throw new Error('FISCAL_CERTIFICATE_INSERT_NOT_VISIBLE');
    return created;
  }

  async listAlerts(tx: DatabaseTransaction, scope: CertificateScope, certificateId: string): Promise<ExpiryAlertRow[]> {
    if (!isCertificateUuid(certificateId)) return [];
    const result = await tx.execute(sql`
      SELECT id::text AS id, tenant_id, company_id, certificate_id::text AS certificate_id, establishment_id::text AS establishment_id,
             threshold_days, not_after, created_at, created_by
        FROM public.fiscal_certificate_expiry_alerts
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND certificate_id = ${certificateId.toLowerCase()}::uuid
       ORDER BY threshold_days DESC`);
    return (result.rows as AlertDbRow[]).map(alertOf);
  }

  async insertAlert(tx: DatabaseTransaction, scope: CertificateScope, alert: NewExpiryAlertRow): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.fiscal_certificate_expiry_alerts (tenant_id, company_id, certificate_id, establishment_id, threshold_days, not_after,
        created_at, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${alert.certificateId}::uuid, ${alert.establishmentId}::uuid, ${alert.thresholdDays},
        ${alert.notAfter}::timestamptz, ${alert.createdAt}::timestamptz, ${alert.createdBy})
      ON CONFLICT ON CONSTRAINT fiscal_certificate_expiry_alerts_once_key DO NOTHING
      RETURNING id`);
    return result.rows.length > 0;
  }

  async findSecret(tx: DatabaseTransaction, scope: CertificateScope, establishmentId: string, kind: EstablishmentSecretKind): Promise<EstablishmentSecretRow | null> {
    if (!isCertificateUuid(establishmentId)) return null;
    const result = await tx.execute(sql`${SECRET_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND establishment_id = ${establishmentId.toLowerCase()}::uuid
        AND kind = ${kind}`);
    const row = result.rows[0] as SecretDbRow | undefined;
    return row ? secretOf(row) : null;
  }

  async upsertSecret(tx: DatabaseTransaction, scope: CertificateScope, row: NewEstablishmentSecretRow): Promise<EstablishmentSecretRow> {
    await tx.execute(sql`
      INSERT INTO public.fiscal_establishment_secrets (id, tenant_id, company_id, establishment_id, kind, public_ref, credential_envelope, key_id,
        created_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.establishmentId}::uuid, ${row.kind}, ${row.publicRef},
        ${JSON.stringify(row.credentialEnvelope)}::jsonb, ${row.keyId}, ${row.at}::timestamptz, ${row.actorId}, ${row.actorId})
      ON CONFLICT ON CONSTRAINT fiscal_establishment_secrets_kind_key DO UPDATE
        SET public_ref = EXCLUDED.public_ref, credential_envelope = EXCLUDED.credential_envelope, key_id = EXCLUDED.key_id,
            updated_by = EXCLUDED.updated_by`);
    const saved = await this.findSecret(tx, scope, row.establishmentId, row.kind);
    if (!saved) throw new Error('FISCAL_SECRET_WRITE_NOT_VISIBLE');
    return saved;
  }

  async recordProviderCall(tx: DatabaseTransaction, scope: CertificateScope, call: ProviderCallRecord): Promise<void> {
    // fiscal_audit_events (baseline): tipo 'nfe' como na rota antiga do certificado; referência sem dado do arquivo.
    await tx.execute(sql`
      INSERT INTO public.fiscal_audit_events (tenant_id, company_id, actor_id, request_id, type, reference, operation, outcome, error_code,
        occurred_at, provider_id)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${call.actorId}, ${call.requestId}, 'nfe', ${call.reference}, ${call.operation},
        ${call.outcome}, ${call.errorCode}, ${call.occurredAt}::timestamptz, ${call.providerId})`);
  }
}

export function postgresCertificateStore(database: DatabaseService): PostgresCertificateStore {
  return new PostgresCertificateStore(database);
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste sem banco)
 * ---------------------------------------------------------------------------------------------- */

type Scoped = { tenantId: string; companyId: string };
const sameScope = (row: Scoped, scope: CertificateScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

export type InMemoryCertificateStore = CertificateStore<unknown> & {
  readonly memory: {
    establishments: Array<CertificateEstablishmentRef & Scoped>;
    certificates: CertificateRow[];
    alerts: ExpiryAlertRow[];
    secrets: EstablishmentSecretRow[];
    providerCalls: Array<ProviderCallRecord & Scoped>;
    /** F4-H2: remoções gravadas e o que impede remover (o teste preenche notas pendentes e a emissão automática). */
    removals: Array<CertificateRemovalRow & Scoped>;
    /** F4-FIX-O8 (item 7): intenções de remover (gravadas antes do emissor apagar). */
    removalIntents: Array<CertificateRemovalIntentRow & Scoped>;
    pendingDocuments: Map<string, number>;
    autoIssueEnabled: Set<string>;
  };
  seedEstablishment(scope: CertificateScope, seed: { cnpj: string; uf?: string | null; name: string; active?: boolean; id?: string }): CertificateEstablishmentRef;
  /** Tudo o que ficou guardado, em texto (para varrer segredo). */
  dump(): string;
};

export function inMemoryCertificateStore(): InMemoryCertificateStore {
  const memory: InMemoryCertificateStore['memory'] = {
    establishments: [], certificates: [], alerts: [], secrets: [], providerCalls: [], removals: [], removalIntents: [], pendingDocuments: new Map(),
    autoIssueEnabled: new Set(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  // O último enviado (empate no horário: o inserido depois).
  const latest = (rows: CertificateRow[]) => rows.reduce<CertificateRow | null>((best, row) => (!best || row.createdAt >= best.createdAt ? row : best), null);
  const removed = (scope: CertificateScope, certificateId: string) => memory.removals.some((item) => sameScope(item, scope) && item.certificateId === certificateId);
  const latestOf = (scope: CertificateScope, establishmentId: string) =>
    latest(memory.certificates.filter((item) => sameScope(item, scope) && item.establishmentId === establishmentId.toLowerCase()));
  return {
    memory,
    transaction: async (_scope, work) => work(undefined),
    auditTransaction: () => undefined,
    async findEstablishment(_tx, scope, id) {
      const row = memory.establishments.find((item) => item.id === id.toLowerCase() && sameScope(item, scope));
      return row ? { id: row.id, name: row.name, cnpj: row.cnpj, uf: row.uf, active: row.active } : null;
    },
    async findCertificate(_tx, scope, id) {
      const row = memory.certificates.find((item) => item.id === id.toLowerCase() && sameScope(item, scope));
      return row ? copy(row) : null;
    },
    async currentCertificate(_tx, scope, establishmentId) {
      const row = latestOf(scope, establishmentId);
      return row && !removed(scope, row.id) ? copy(row) : null;
    },
    async currentCertificates(_tx, scope) {
      const ids = [...new Set(memory.certificates.filter((item) => sameScope(item, scope)).map((item) => item.establishmentId))];
      return ids.map((id) => latest(memory.certificates.filter((item) => sameScope(item, scope) && item.establishmentId === id))!)
        .filter((row) => !removed(scope, row.id))
        .sort((a, b) => a.notAfter.localeCompare(b.notAfter) || a.id.localeCompare(b.id)).map(copy);
    },
    async certificateState(_tx, scope, establishmentId) {
      const row = latestOf(scope, establishmentId);
      if (!row) return 'none';
      if (removed(scope, row.id)) return 'removed';
      return memory.removalIntents.some((item) => sameScope(item, scope) && item.certificateId === row.id) ? 'removal_pending' : 'active';
    },
    async findRemovalIntent(_tx, scope, certificateId) {
      const row = memory.removalIntents.find((item) => sameScope(item, scope) && item.certificateId === certificateId.toLowerCase());
      if (!row) return null;
      const { tenantId: _tenant, companyId: _company, ...view } = row;
      return copy(view);
    },
    async insertRemovalIntent(_tx, scope, row) {
      const existing = memory.removalIntents.find((item) => sameScope(item, scope) && item.certificateId === row.certificateId);
      const saved = existing ?? { ...copy(row), requestedAt: new Date().toISOString(), ...scope };
      if (!existing) memory.removalIntents.push(saved);
      const { tenantId: _tenant, companyId: _company, ...view } = saved;
      return copy(view);
    },
    async removalBlockers(_tx, _scope, establishmentId) {
      const id = establishmentId.toLowerCase();
      return { pendingDocuments: memory.pendingDocuments.get(id) ?? 0, autoIssueEnabled: memory.autoIssueEnabled.has(id) };
    },
    async insertRemoval(_tx, scope, row) {
      if (removed(scope, row.certificateId)) return null;
      const saved: CertificateRemovalRow & Scoped = { ...copy(row), removedAt: new Date().toISOString(), ...scope };
      memory.removals.push(saved);
      const { tenantId: _tenant, companyId: _company, ...view } = saved;
      return copy(view);
    },
    async insertCertificate(_tx, scope, row) {
      if (memory.certificates.some((item) => item.id === row.id)) throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'fiscal_certificates_pkey' });
      const saved: CertificateRow = { ...copy(row), tenantId: scope.tenantId, companyId: scope.companyId };
      memory.certificates.push(saved);
      return copy(saved);
    },
    async listAlerts(_tx, scope, certificateId) {
      return memory.alerts.filter((item) => sameScope(item, scope) && item.certificateId === certificateId)
        .sort((a, b) => b.thresholdDays - a.thresholdDays).map(copy);
    },
    async insertAlert(_tx, scope, alert) {
      if (memory.alerts.some((item) => sameScope(item, scope) && item.certificateId === alert.certificateId && item.thresholdDays === alert.thresholdDays)) return false;
      memory.alerts.push({ ...copy(alert), id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId });
      return true;
    },
    async findSecret(_tx, scope, establishmentId, kind) {
      const row = memory.secrets.find((item) => sameScope(item, scope) && item.establishmentId === establishmentId.toLowerCase() && item.kind === kind);
      return row ? copy(row) : null;
    },
    async upsertSecret(_tx, scope, row) {
      const index = memory.secrets.findIndex((item) => sameScope(item, scope) && item.establishmentId === row.establishmentId && item.kind === row.kind);
      const existing = index >= 0 ? memory.secrets[index]! : null;
      const saved: EstablishmentSecretRow = {
        id: existing?.id ?? row.id, tenantId: scope.tenantId, companyId: scope.companyId, establishmentId: row.establishmentId, kind: row.kind,
        publicRef: row.publicRef, credentialEnvelope: copy(row.credentialEnvelope), keyId: row.keyId, createdAt: existing?.createdAt ?? row.at,
        updatedAt: row.at, createdBy: existing?.createdBy ?? row.actorId, updatedBy: row.actorId,
      };
      if (index >= 0) memory.secrets[index] = saved;
      else memory.secrets.push(saved);
      return copy(saved);
    },
    async recordProviderCall(_tx, scope, call) {
      memory.providerCalls.push({ ...copy(call), tenantId: scope.tenantId, companyId: scope.companyId });
    },
    seedEstablishment(scope, seed) {
      const row = { id: (seed.id ?? randomUUID()).toLowerCase(), name: seed.name, cnpj: seed.cnpj, uf: seed.uf ?? null, active: seed.active ?? true, ...scope };
      memory.establishments.push(row);
      return { id: row.id, name: row.name, cnpj: row.cnpj, uf: row.uf, active: row.active };
    },
    dump() {
      return JSON.stringify({ certificates: memory.certificates, alerts: memory.alerts, secrets: memory.secrets, providerCalls: memory.providerCalls });
    },
  };
}
