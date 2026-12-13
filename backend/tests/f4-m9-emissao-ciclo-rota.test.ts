import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ACCESS_TEST_MEMBERS, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { FakeFiscalProvider, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-M9 (achado no navegador): a tela da NFCom e da NFGas emite pelo `POST /api/fiscal/v2/documents` com a origem
 * `contrato_ciclo` (`<contrato>:<ciclo>`), como os plugins da M5/M6 documentam — mas o zod da rota só aceitava as origens do
 * transporte e da DC-e com id UUID: toda emissão do ciclo voltava 400 "Request validation failed". Agora a origem do ciclo vale para
 * NFCom e NFGas (as notas do ciclo para NF-e/NFS-e continuam na rota do contrato); id fora do formato continua 400.
 */
const CONTRACT = '11111111-1111-4111-8111-111111111111';
const CYCLE = '22222222-2222-4222-8222-222222222222';
const EST = '33333333-3333-4333-8333-333333333333';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function app() {
  const provider = new FakeFiscalProvider();
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalDocuments: { backend: inMemoryFiscalIssuanceBackend(), providers: fakeResolver(provider), calculations: calculations(), quota: fakeQuota(),
      clock: { now: () => new Date('2026-12-15T15:00:00.000Z') } },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  fixtures.push({ close: () => context.close() });
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  return { context, provider };
}

const issue = (type: string, id: string) => ({
  method: 'POST' as const, url: '/api/fiscal/v2/documents', payload: {
    idempotencyKey: `chave-m9-ciclo-${type}-SINTETICO-0001`, previewHash: 'ab'.repeat(32), type, establishmentId: EST, origin: { kind: 'contrato_ciclo', id },
  },
});

describe('F4-M9: emissão da NFCom e da NFGas pela origem do ciclo do contrato (rota da D4)', () => {
  it.each(['nfcom', 'nfgas'])('%s com origem contrato_ciclo passa da validação e chega ao serviço da emissão', async (type) => {
    const { context, provider } = await app();
    const response = await sendAs(context.app, 'dono-1', issue(type, `${CONTRACT}:${CYCLE}`));
    const error = JSON.parse(response.body).error as { code?: string } | undefined;
    // Passou do zod e da permissão: o leitor da origem do ciclo procura o contrato (que não existe neste app de teste).
    expect({ status: response.statusCode, code: error?.code }, response.body).toEqual({ status: 404, code: 'FISCAL_ORIGIN_NOT_FOUND' });
    expect(provider.issued).toHaveLength(0);
  });

  it('o ciclo continua recusado (400) para os modelos que têm a rota do contrato e com o id fora do formato <contrato>:<ciclo>', async () => {
    const { context } = await app();
    for (const [type, id] of [['nfse', `${CONTRACT}:${CYCLE}`], ['nfe', `${CONTRACT}:${CYCLE}`], ['nfcom', CONTRACT], ['nfcom', `${CONTRACT}:x`]] as const) {
      const response = await sendAs(context.app, 'dono-1', issue(type, id));
      expect(response.statusCode, `${type} ${id}: ${response.body}`).toBe(400);
    }
  });

  // FIX-O15 (10): o id malformado caía no z.union e voltava o 400 genérico "Request validation failed."; agora o 400 (mesmo
  // código VALIDATION_ERROR) diz em português o formato esperado.
  it.each([
    ['só o contrato', CONTRACT],
    ['ciclo que não é UUID', `${CONTRACT}:x`],
    ['separador errado', `${CONTRACT}/${CYCLE}`],
    ['três partes', `${CONTRACT}:${CYCLE}:${CYCLE}`],
    ['vazio', ''],
    ['número', 42],
  ])('origem contrato_ciclo malformada (%s) → 400 VALIDATION_ERROR com o formato esperado', async (_label, id) => {
    const { context, provider } = await app();
    for (const type of ['nfcom', 'nfgas']) {
      const response = await sendAs(context.app, 'dono-1', issue(type, id as string));
      const error = JSON.parse(response.body).error as { code?: string; message?: string; details?: Record<string, unknown> };
      expect(response.statusCode, response.body).toBe(400);
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.message).toBe('A origem do ciclo do contrato é <id do contrato>:<id do ciclo> (dois UUIDs separados por dois-pontos).');
      expect(error.details).toMatchObject({ field: 'origin.id', expected: '<id do contrato>:<id do ciclo>' });
    }
    expect(provider.issued).toHaveLength(0);
  });

  it('as outras recusas do corpo continuam no 400 de validação de sempre (o aviso do ciclo é só para o id do ciclo)', async () => {
    const { context } = await app();
    const response = await sendAs(context.app, 'dono-1', issue('nfse', `${CONTRACT}:${CYCLE}`));
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Request validation failed.' });
  });
});
