import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  PROVIDER_REQUEST_MAX_RETENTION_DAYS, PROVIDER_REQUEST_RETENTION_JOB, purgeStaleProviderRequests, providerRequestRetentionFiscalJob,
} from '../api/src/fiscal/issuance/provider-request-retention.job.js';
import { FISCAL_JOBS } from '../api/src/scheduler/fiscal-jobs.js';
import {
  EMPTY_FINANCE_SNAPSHOT, EMPTY_FISCAL_SNAPSHOT, PrivacySubjectError, anonymizationResponseText, buildPartyPersonalDataExport, planPartyAnonymization,
} from '../api/src/privacy/subject-requests/index.js';

import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { AnonymizationInput, FiscalSnapshot, PartyPersonalDataSource } from '../api/src/privacy/subject-requests/index.js';

/*
 * F4-H5 (REQ-F4-081): LGPD do titular no fiscal, sem banco.
 *   1. exportação: a seção `fiscal` lista as notas em que a pessoa é destinatária (chave, número, valor, data, situação e os
 *      arquivos XML/PDF sob pedido), as notas que ela EMITIU contra a empresa (recebidas) e os envios da nota a ela (e-mail só
 *      mascarado); o cadastro exporta o NIF do estrangeiro;
 *   2. anonimização: nota em trânsito recusa (409 PARTY_HAS_PENDING_FISCAL); nota e XML ficam como estão e a resposta do pedido
 *      registra o motivo legal (guarda fiscal, LGPD art. 16, I, classe 5 `nota_fiscal`) e a guarda do cadastro vai até o fim do
 *      prazo da nota;
 *   3. prazo máximo de guarda do corpo cifrado da 1ª transmissão (ruling da H5: 30 dias da reserva): a rotina
 *      `corpo-envio-vencido` apaga o corpo de nota presa há mais que isso e deixa o resto;
 *   4. migração 20261210001390: a função da anonimização do fiscal é SECURITY DEFINER do migrador, NÃO mexe no gatilho de guarda
 *      da nota, e o down recusa depois de usada.
 * O banco real (RLS, gatilhos e a função) fica em f4-lgpd-fiscal.integration.test.ts.
 */
const NOW = new Date('2026-12-11T15:00:00.000Z');

function fiscal(overrides: Partial<FiscalSnapshot> = {}): FiscalSnapshot {
  return { ...EMPTY_FISCAL_SNAPSHOT, ...overrides };
}

function input(overrides: Partial<AnonymizationInput> = {}): AnonymizationInput {
  return {
    party: { id: 'p-1', name: 'Pessoa SINTETICA', document: { kind: 'cpf', value: '52998224725' }, anonymizedAt: null },
    protocol: 'LGPD-2026-000901', sales: [], receivables: [], contracts: [], finance: { ...EMPTY_FINANCE_SNAPSHOT }, fiscal: fiscal(), now: NOW,
    ...overrides,
  };
}

describe('F4-H5: exportação do titular cobre o fiscal', () => {
  const source = (): PartyPersonalDataSource => ({
    party: {
      id: 'p-1', kind: 'pf', roles: ['customer'], name: 'Pessoa SINTETICA', tradeName: null, document: null, stateRegistration: null, stateRegistrationUf: null,
      municipalRegistration: null, foreignTaxId: 'NIF-SINTETICO-01', foreignTaxIdAbsenceReason: null, email: null, phone: null, mobile: null, birthDate: null,
      notes: null, tags: [], active: true, deleted: false, anonymizedAt: null, retentionUntil: null, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    },
    addresses: [], contacts: [], sales: [], receivables: [], contracts: [], opportunities: [], creditChecks: [], importRows: 0, privacyRequests: [], auditEvents: 0,
    fiscal: {
      documents: [{ id: 'nota-1', type: 'nfe', purpose: 'normal', status: 'autorizada', number: '15', series: '1', accessKey: '3'.repeat(44), factDate: '2026-12-05',
        authorizedAt: '2026-12-05T12:01:00.000Z', totalCents: 12_345, environment: 'homologacao', files: [{ id: 'arquivo-xml-1', kind: 'xml' }] }],
      received: [{ id: 'recebida-1', accessKey: '4'.repeat(44), issuerName: 'Pessoa SINTETICA', totalCents: 5_000, issuedAt: '2026-12-02T10:00:00.000Z' }],
      deliveries: [{ documentId: 'nota-1', recipientMask: 'p***@exemplo.test', outcome: 'enviado', sentAt: '2026-12-05T12:05:00.000Z' }],
    },
  });

  it('lista as notas da pessoa (chave, número, valor, data, situação, XML sob pedido), as recebidas dela e os envios mascarados', () => {
    const exported = buildPartyPersonalDataExport(source(), NOW);
    expect(exported.fiscal.documents).toEqual([expect.objectContaining({ id: 'nota-1', accessKey: '3'.repeat(44), number: '15', totalCents: 12_345,
      factDate: '2026-12-05', status: 'autorizada', files: [{ id: 'arquivo-xml-1', kind: 'xml' }] })]);
    expect(exported.fiscal.received).toHaveLength(1);
    expect(exported.fiscal.deliveries[0]!.recipientMask).toBe('p***@exemplo.test');
    expect(exported.subject.foreignTaxId).toBe('NIF-SINTETICO-01');
    expect(exported.legalNotice).toMatch(/nota fiscal/iu);
    expect(exported.legalNotice).toMatch(/XML/u);
  });

  it('sem nada fiscal: listas vazias (nunca ausente)', () => {
    const { fiscal: _ignored, ...rest } = source();
    expect(buildPartyPersonalDataExport(rest, NOW).fiscal).toEqual({ documents: [], received: [], deliveries: [] });
  });
});

describe('F4-H5: anonimização não fere a guarda fiscal', () => {
  it('nota da pessoa em trânsito recusa (409 PARTY_HAS_PENDING_FISCAL) dizendo o que esperar', () => {
    let error: unknown;
    try {
      planPartyAnonymization(input({ fiscal: fiscal({ pendingDocuments: 2 }) }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PrivacySubjectError);
    expect(error).toMatchObject({ statusCode: 409, code: 'PARTY_HAS_PENDING_FISCAL', details: { pendingDocuments: 2 } });
    expect((error as Error).message).toMatch(/autoridade/u);
  });

  it('nota e XML ficam: a resposta registra o motivo legal e a guarda do cadastro vai até o fim do prazo da nota (classe 5)', () => {
    const plan = planPartyAnonymization(input({ fiscal: fiscal({ documents: [
      { id: 'nota-1', status: 'autorizada', factDate: '2026-12-05' },
      { id: 'nota-2', status: 'cancelada', factDate: '2027-02-10' },
    ] }) }));
    expect(plan.fiscalDocuments).toBe(2);
    expect(plan.partyRetentionUntil).toBe('2032-12-31');
    const text = anonymizationResponseText(plan);
    expect(text).toMatch(/2 nota\(s\) fiscal\(is\)/u);
    expect(text).toMatch(/LGPD art\. 16, I/u);
    expect(text).toMatch(/guarda fiscal/u);
    // Nada do fiscal entra em privacy_retention_records: o XML guardado já é o registro (nome e documento ficam nele).
    expect(plan.retention).toEqual([]);
  });

  it('sem nota: nada muda no plano de antes', () => {
    const plan = planPartyAnonymization(input());
    expect(plan.fiscalDocuments).toBe(0);
    expect(anonymizationResponseText(plan)).not.toMatch(/nota\(s\) fiscal/u);
  });
});

describe('F4-H5: prazo máximo de guarda do corpo cifrado da 1ª transmissão', () => {
  const scope = { tenantId: 'tenant-h5', companyId: 'empresa-h5' };
  let seq = 0;
  function row(status: FiscalDocumentRow['status'], createdAt: string, extra: Partial<FiscalDocumentRow> = {}): FiscalDocumentRow {
    seq += 1;
    return {
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, ...scope, establishmentId: 'estab-h5', providerId: 'open_notas_br', environment: 'simulacao',
      authority: 'simulador', type: 'nfe', purpose: 'normal', origin: { kind: 'manual', id: `origem-${seq}` }, originOwnerId: 'pessoa-h5', attempt: 1,
      reference: `H5${String(seq).padStart(14, '0')}`, replacesReference: null, replacesDocumentId: null, status, providerStatus: status === 'erro_envio' ? 'nao_localizada' : status,
      providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null, authorizedAt: null, processedAt: null,
      authorityStatusCode: null, authorityEnvironment: null, factDate: createdAt.slice(0, 10), calculationId: `calc-${seq}`, previewHash: 'a'.repeat(64),
      totals: { documentCents: 1_000, withheldCents: 0, expectedNetCents: 1_000 }, recipientPartyId: null, referencedDocumentId: null, standingApprovalId: null,
      rejection: null, recheck: { pendingSince: createdAt, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null },
      issueIdempotencyKeyHash: `k${seq}`.padEnd(64, '0'), issueRequestHash: 'b'.repeat(64), rowVersion: 0, createdBy: 'pessoa-h5', createdAt, updatedAt: createdAt,
      providerConnectionRef: null, providerRequest: { algorithm: 'AES-256-GCM', version: 1, keyId: 'k', salt: 's', iv: 'i', ciphertext: 'c', authTag: 't' },
      ...extra,
    } as FiscalDocumentRow;
  }

  it('o prazo é 30 dias da reserva; a rotina apaga o corpo de nota presa há mais que isso e só ele', async () => {
    expect(PROVIDER_REQUEST_MAX_RETENTION_DAYS).toBe(30);
    const backend = inMemoryFiscalIssuanceBackend();
    const stuck = row('situacao_incerta', '2026-11-10T12:00:00.000Z');
    const failed = row('erro_envio', '2026-11-01T12:00:00.000Z');
    const recent = row('situacao_incerta', '2026-11-12T15:00:01.000Z');
    for (const item of [stuck, failed, recent]) expect(await backend.transaction(scope, (tx) => backend.repository.insertReservation(tx, item))).toBe(true);

    const result = await purgeStaleProviderRequests(backend, scope, NOW);
    expect(result).toEqual({ processed: 2, failed: 0 });
    const read = (id: string) => backend.transaction(scope, (tx) => backend.repository.findById(tx, scope, id));
    expect((await read(stuck.id))!.providerRequestStored).toBe(false);
    expect((await read(failed.id))!.providerRequestStored).toBe(false);
    expect((await read(recent.id))!.providerRequestStored).toBe(true);
    // Só o corpo: situação e versão da nota seguem (a versão sobe uma vez, pela gravação).
    expect((await read(stuck.id))!.status).toBe('situacao_incerta');
    // Rodar de novo não faz nada.
    expect(await purgeStaleProviderRequests(backend, scope, NOW)).toEqual({ processed: 0, failed: 0 });
  });

  it('FIX-O9 (24): falha ao apagar um corpo é registrada com o motivo SANITIZADO (sem payload nem dado pessoal) e não para a rodada', async () => {
    const backend = inMemoryFiscalIssuanceBackend();
    const first = row('situacao_incerta', '2026-11-01T12:00:00.000Z');
    const second = row('situacao_incerta', '2026-11-02T12:00:00.000Z');
    for (const item of [first, second]) expect(await backend.transaction(scope, (tx) => backend.repository.insertReservation(tx, item))).toBe(true);
    const original = backend.repository.clearProviderRequest.bind(backend.repository);
    backend.repository.clearProviderRequest = async (tx, s, id, version, now) => {
      if (id === first.id) throw Object.assign(new Error('falha SINTETICA com CPF 123.456.789-09 e corpo {"dest":"Fulano"}'), { code: '40001' });
      return original(tx, s, id, version, now);
    };
    const logged: Array<{ payload: Record<string, unknown>; message: string }> = [];
    const result = await purgeStaleProviderRequests(backend, scope, NOW, { logger: { error: (payload, message) => { logged.push({ payload, message }); } } });
    expect(result).toEqual({ processed: 1, failed: 1 });
    expect(logged).toHaveLength(1);
    expect(logged[0]!.payload).toEqual({ event: 'fiscal_provider_request_purge_failed', documentId: first.id, errorName: 'Error', errorCode: '40001' });
    expect(JSON.stringify(logged)).not.toMatch(/123\.456|Fulano|dest/u);
  });

  it('a rotina está no worker fiscal, uma vez por dia da empresa', () => {
    expect(providerRequestRetentionFiscalJob.name).toBe(PROVIDER_REQUEST_RETENTION_JOB);
    expect(PROVIDER_REQUEST_RETENTION_JOB).toBe('corpo-envio-vencido');
    expect(providerRequestRetentionFiscalJob.oncePerBusinessDay).toBe(true);
    expect(FISCAL_JOBS.map((job) => job.name)).toContain('corpo-envio-vencido');
  });
});

describe('F4-H5: migração 20261210001390_f4_lgpd_fiscal', () => {
  const up = readFileSync(new URL('../api/src/database/migration/scripts/20261210001390_f4_lgpd_fiscal.sql', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
  const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261210001390_f4_lgpd_fiscal.sql', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

  it('função SECURITY DEFINER do migrador, search_path fixo, sem PUBLIC, só o app executa', () => {
    expect(up).toMatch(/CREATE FUNCTION dz23_private\.f4_anonymize_party_fiscal\(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text,\n\s+p_previous_name text, p_previous_document text\) RETURNS jsonb\n\s+LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(up).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text) FROM PUBLIC;');
    expect(up).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text) TO dz23_app;');
  });

  it('não recria o gatilho de guarda da nota (documento fiscal e XML intocados); só apaga provider_request', () => {
    expect(up).not.toMatch(/FUNCTION dz23_private\.f4_fiscal_document_guard\(\)\s+RETURNS/u);
    expect(up).not.toMatch(/fiscal_document_files/u);
    const updates = [...up.matchAll(/UPDATE public\.fiscal_documents AS d\n\s+SET ([^\n]+)/gu)].map((match) => match[1]);
    expect(updates).toEqual(['provider_request = NULL, row_version = d.row_version + 1']);
  });

  it('o down recusa depois de usada e devolve o gatilho só-inserção dos envios', () => {
    expect(down).toContain('DZ23_F4_LGPD_FISCAL_DOWN_HAS_ROWS');
    expect(down).toContain("recipient_mask = 'removido (LGPD)'");
    expect(down).toContain('FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();');
    expect(down).toContain('DROP FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text);');
  });
});
