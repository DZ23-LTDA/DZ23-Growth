import { describe, expect, it } from 'vitest';

import { documentAuditEvents, documentShares, documentUploadSessions, tenantDocuments } from '../api/src/documents/document.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';

/*
 * F1-FIX18 item 4 (auditoria Codex do FIX17): na linha do tempo, o evento de documento era
 * filtrado por QUEM AGIU, não pelo DONO do documento. "Só os seus" via o evento que ele mesmo fez
 * no documento do colega (e não via o que o colega fez no documento dele). Agora decide o dono do
 * documento (quem o criou): documento → o próprio; compartilhamento → o documento compartilhado;
 * envio → quem abriu o envio. Dono desconhecido (registro sumido): "só os seus" não vê (falha
 * fechada); quem vê todos os documentos continua vendo.
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const me = 'usuario-1';
const colleague = 'colega-1';
const ids = {
  myDoc: '7c123da0-8552-4f2e-97fb-d7ed0d37c455',
  colleagueDoc: '8c123da0-8552-4f2e-97fb-d7ed0d37c455',
  goneDoc: '9c123da0-8552-4f2e-97fb-d7ed0d37c455',
  myShare: 'a1123da0-8552-4f2e-97fb-d7ed0d37c455',
  colleagueUpload: 'b2123da0-8552-4f2e-97fb-d7ed0d37c455',
};

function access(ownOnly: boolean): EffectiveAccess {
  return {
    profileId: 'p', profileName: 'Documentos', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: [{ resource: 'documents', actions: ['view'], ownOnly }],
  };
}

function fakeDatabase(rows: Map<unknown, Array<Record<string, unknown>>>): DatabaseService {
  const chain = (table: unknown) => {
    const result = { execute: async () => rows.get(table) ?? [] };
    return { orderBy: () => ({ limit: () => result }), limit: () => result, execute: result.execute };
  };
  const transaction = { select: () => ({ from: (table: unknown) => ({ where: () => chain(table) }) }) };
  return { withTenantScope: async (_scope: unknown, callback: (tx: unknown) => unknown) => callback(transaction) } as unknown as DatabaseService;
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
const rows = new Map<unknown, Array<Record<string, unknown>>>([
  [documentAuditEvents, [
    // Eu agi no documento do colega: não é meu.
    { id: 'e-eu-no-do-colega', action: 'document.share_created', targetType: 'document', targetId: ids.colleagueDoc, actorId: me, occurredAt: at(1) },
    // O colega agiu no MEU documento: é meu.
    { id: 'e-colega-no-meu', action: 'document.created', targetType: 'document', targetId: ids.myDoc, actorId: colleague, occurredAt: at(2) },
    // Compartilhamento do meu documento, criado pelo colega: decide o documento.
    { id: 'e-share-do-meu', action: 'document.share_accessed', targetType: 'share', targetId: ids.myShare, actorId: colleague, occurredAt: at(3) },
    // Envio aberto pelo colega, com o meu id de ator no evento: decide quem abriu o envio.
    { id: 'e-upload-do-colega', action: 'document.upload_reserved', targetType: 'upload', targetId: ids.colleagueUpload, actorId: me, occurredAt: at(4) },
    // Documento que sumiu: dono desconhecido.
    { id: 'e-sumido', action: 'document.created', targetType: 'document', targetId: ids.goneDoc, actorId: me, occurredAt: at(5) },
  ]],
  [tenantDocuments, [
    { id: ids.myDoc, createdBy: me },
    { id: ids.colleagueDoc, createdBy: colleague },
  ]],
  [documentShares, [{ id: ids.myShare, documentId: ids.myDoc, createdBy: colleague }]],
  [documentUploadSessions, [{ id: ids.colleagueUpload, createdBy: colleague, documentId: null }]],
]);

describe('F1-FIX18 item 4: evento de documento decide pelo dono do documento', () => {
  it('"só os seus" vê os eventos dos próprios documentos, inclusive os feitos pelo colega; nada do colega nem de documento sumido', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const events = await service.timeline(scope, 100, { resource: 'documents' }, operationalVisibilityFor(me, access(true)));
    expect(events.map((event) => event.id).sort()).toEqual(['document:e-colega-no-meu', 'document:e-share-do-meu']);
  });

  it('quem vê todos os documentos vê todos os eventos, inclusive o de documento sumido', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const events = await service.timeline(scope, 100, { resource: 'documents' }, operationalVisibilityFor(me, access(false)));
    expect(events).toHaveLength(5);
  });
});
