import { describe, expect, it } from 'vitest';

import { buildPartyPersonalDataExport, PERSONAL_DATA_EXPORT_NOTICE } from '../api/src/privacy/subject-requests/party-personal-data.export.js';

import type { ExportServiceOrder, PartyPersonalDataSource } from '../api/src/privacy/subject-requests/subject-requests.types.js';

/*
 * FIX-O11D (REQ-F5-121): a exportação do titular (LGPD art. 18, II e V) traz as ordens de serviço dele — dados da OS, itens,
 * checklist, o aceite e a EXISTÊNCIA das fotos e do traço da assinatura, só pela referência (id, tipo, SHA-256), sem o caminho do
 * arquivo. Sem OS, a seção vem vazia. A prova no Postgres real está em f5-fix-o11d-lgpd-os-pdv.integration.test.ts.
 */
const base: PartyPersonalDataSource = {
  party: {
    id: 'p-1', kind: 'pf', roles: ['customer'], name: 'Titular SINTETICO', tradeName: null, document: { kind: 'cpf', value: '52998224725' },
    stateRegistration: null, stateRegistrationUf: null, municipalRegistration: null, foreignTaxId: null, foreignTaxIdAbsenceReason: null,
    email: null, phone: null, mobile: null, birthDate: null, notes: null, tags: [], active: true, deleted: false, anonymizedAt: null,
    retentionUntil: null, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
  },
  addresses: [], contacts: [], sales: [], receivables: [], contracts: [], opportunities: [], creditChecks: [], importRows: 0, privacyRequests: [], auditEvents: 0,
};

const order: ExportServiceOrder = {
  id: 'os-1', number: 'OS-000001', status: 'concluida', equipmentDescription: 'Celular SINTETICO', equipmentSerial: 'SN-1', reportedIssue: 'Não liga SINTETICO',
  diagnosis: null, totalCents: 25000, cancelReason: null, createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-02T12:00:00.000Z',
  items: [{ kind: 'servico', description: 'Diagnóstico SINTETICO', qtyMilli: 1000, unitPriceCents: 25000, discountCents: 0, totalCents: 25000 }],
  checklist: [{ itemLabel: 'Liga?', itemType: 'sim_nao', answer: false, answeredAt: '2026-12-02T10:30:00.000Z' }],
  acceptance: {
    kind: 'assinatura', signerName: 'Titular SINTETICO', signerDocument: '52998224725', signedAt: '2026-12-02T11:00:00.000Z',
    contentSha256: 'a'.repeat(64), signatureAttachmentId: 'anexo-2', anonymizedAt: null,
  },
  attachments: [
    { id: 'anexo-1', kind: 'foto', mimeType: 'image/jpeg', sizeBytes: 1200, sha256: 'b'.repeat(64), createdAt: '2026-12-02T10:10:00.000Z', removedAt: null, purgedAt: null },
    { id: 'anexo-2', kind: 'assinatura', mimeType: 'image/png', sizeBytes: 300, sha256: 'c'.repeat(64), createdAt: '2026-12-02T11:00:00.000Z', removedAt: null, purgedAt: null },
  ],
};

describe('FIX-O11D: exportação do titular com as ordens de serviço', () => {
  it('traz a seção serviceOrders (contagem e cópia das OS: dados, itens, checklist, aceite e a referência das fotos e do traço)', () => {
    const source: PartyPersonalDataSource = { ...base, serviceOrders: [order] };
    const exported = buildPartyPersonalDataExport(source, new Date('2026-12-20T12:00:00.000Z'));
    expect(exported.serviceOrders).toEqual({ count: 1, items: [order] });
    // Cópia: mexer na exportação não muda a fonte.
    exported.serviceOrders.items[0]!.attachments.pop();
    expect(order.attachments).toHaveLength(2);
    expect(JSON.stringify(exported)).not.toMatch(/objectKey|service-orders\//u);
  });

  it('sem OS a seção vem vazia; o aviso legal explica a guarda da OS e que o arquivo sai sob pedido', () => {
    const exported = buildPartyPersonalDataExport(base, new Date('2026-12-20T12:00:00.000Z'));
    expect(exported.serviceOrders).toEqual({ count: 0, items: [] });
    expect(PERSONAL_DATA_EXPORT_NOTICE).toMatch(/Ordens de serviço/u);
    expect(PERSONAL_DATA_EXPORT_NOTICE).toMatch(/fotos e do traço da assinatura/u);
    // FIX-PEND-88: o prazo decidido (5 anos depois do fechamento da OS, mesmo depois da anonimização) e o apagamento no fim.
    expect(PERSONAL_DATA_EXPORT_NOTICE).toMatch(/5 anos depois do fechamento da OS/u);
    expect(PERSONAL_DATA_EXPORT_NOTICE).toMatch(/mesmo depois da anonimização/u);
    expect(PERSONAL_DATA_EXPORT_NOTICE).not.toMatch(/prazo ainda em validação/u);
  });
});
