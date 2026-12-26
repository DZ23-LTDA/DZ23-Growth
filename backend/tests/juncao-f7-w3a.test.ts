/** JUNCAO-W3A: o que só se prova com o servidor inteiro montado: o catálogo de funções (F7-K1) e a leitura de documentos (F7-C4). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DeveloperApiKeyService, InMemoryDeveloperApiKeyRepository } from '../api/src/developer/index.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { buildReadCards, cardJsonSchema } from '../api/src/function-catalog/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { nota2026Xml } from './helpers/nfe-reforma-fixtures.js';

import type { OpenApiSource } from '../api/src/function-catalog/index.js';

const stored = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/openapi/dz23-api-1.0.openapi.json'), 'utf8')) as OpenApiSource;

describe('JUNCAO-W3A: servidor montado', () => {
  it('o catálogo sobe com o contrato do servidor, uma vez só, e com os mesmos campos do contrato guardado', async () => {
    const context = await buildTestApp();
    try {
      await context.app.ready();
      const catalog = context.app.getFunctionCatalog();
      expect(context.app.getFunctionCatalog()).toBe(catalog);
      const reads = catalog.cards.filter((card) => card.groups.includes('consultar'));
      expect(reads.map((card) => [card.key, cardJsonSchema(card)])).toEqual(buildReadCards(stored).map((card) => [card.key, cardJsonSchema(card)]));
    } finally {
      await context.close();
    }
  });

  it('leitura de documentos: a IA pode enviar e ver; conferir e confirmar fica com a sessão da pessoa', async () => {
    const context = await buildTestApp();
    try {
      await context.app.ready();
      const catalog = context.app.getFunctionCatalog();
      expect(catalog.get('sofia.leitura_ver')).toMatchObject({ route: 'GET /api/sofia/extractions/:id', risk: 'leitura_sensivel', foreignText: true });
      expect(catalog.pendingCards).toContain('POST /api/sofia/extractions');
      for (const route of ['POST /api/sofia/extractions/:id/confirm', 'POST /api/sofia/extractions/:id/refuse']) {
        expect(catalog.exclusions.find((item) => item.route === route)?.reason, route).toContain('sessão de uma pessoa');
      }
      const anonymous = await context.app.inject({ method: 'GET', url: '/api/sofia/extractions/00000000-0000-4000-8000-000000000001' });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await context.close();
    }
  });

  it('nota em XML pela rota: confirmar lança o título (201) com o XML anexado, e o arquivo baixado é o mesmo que entrou', async () => {
    const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
    const setup = inMemoryFinanceSetupBackend();
    await setup.memory.repository.provisionDefaults(scope);
    const context = await buildTestApp({}, { ...accessTestMemberData(), financeSetup: { backend: setup } } as Parameters<typeof buildTestApp>[1]);
    try {
      await context.app.ready();
      const mark = '----dz23w3a';
      const sent = await context.app.inject({
        method: 'POST', url: '/api/sofia/extractions',
        headers: { authorization: `Bearer ${await accessTestToken('admin-1')}`, 'content-type': `multipart/form-data; boundary=${mark}` },
        payload: Buffer.concat([Buffer.from(`--${mark}\r\nContent-Disposition: form-data; name="file"; filename="nota.xml"\r\nContent-Type: application/xml\r\n\r\n`), nota2026Xml(), Buffer.from(`\r\n--${mark}--\r\n`)]),
      });
      expect(sent.statusCode, sent.body).toBe(201);
      const url = `/api/sofia/extractions/${sent.json().data.id}/confirm`;
      const fields = { direction: 'pagar', amountCents: 123456, installments: [{ dueDate: '2027-01-20', amountCents: 123456 }], description: 'Conta SINTETICA', categoryId: defaultCategoryId(scope, 'aluguel'), competenceDate: '2027-01-10' };
      const shown = await sendAs(context.app, 'admin-1', { method: 'POST', url, payload: { fields } });
      expect([shown.statusCode, shown.json().data.preview?.attached], shown.body).toEqual([200, true]);
      const done = await sendAs(context.app, 'admin-1', { method: 'POST', url, payload: { fields, previewHash: shown.json().data.previewHash } });
      expect([done.statusCode, done.json().data.attached], done.body).toEqual([201, true]);
      // O título está no razão do próprio aplicativo, o mesmo que a tela consulta.
      const title = await sendAs(context.app, 'admin-1', { method: 'GET', url: `/api/finance/documents/${done.json().data.documentId}` });
      expect(title.statusCode, title.body).toBe(200);
      const [attachment] = title.json().data.document.attachments as Array<{ id: string; mime: string; fileName: string }>;
      expect(attachment).toMatchObject({ mime: 'application/xml', fileName: 'nota.xml' });
      const file = await sendAs(context.app, 'admin-1', { method: 'GET', url: `/api/finance/documents/${done.json().data.documentId}/attachments/${attachment!.id}` });
      expect([file.statusCode, file.headers['content-type'], file.headers['x-content-type-options']], file.body.slice(0, 200)).toEqual([200, 'application/xml', 'nosniff']);
      expect(file.headers['content-disposition']).toMatch(/^attachment/u);
      expect(file.rawPayload.equals(Buffer.from(nota2026Xml()))).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('chave de API: a permissão da conexão nasce na mesma gravação; se ela falhar, a chave não existe', async () => {
    const repository = new InMemoryDeveloperApiKeyRepository();
    const service = new DeveloperApiKeyService({ create: async () => repository });
    const input = { tenantId: 't', companyId: 'c', actorId: 'ana', requestId: 'r', name: 'Chave SINTETICA', environment: 'production' as const, permissions: ['contacts:read' as const], ipAllowlist: [] };
    const born: string[] = [];
    const { record } = await service.create({ ...input, connection: async (key) => { born.push(key.id); } });
    expect(born).toEqual([record.id]);
    await expect(service.create({ ...input, connection: async () => { throw new Error('banco fora SINTETICO'); } })).rejects.toThrow('banco fora SINTETICO');
    expect(repository.records.map(({ id }) => id)).toEqual([record.id]);
  });

  it('leitor de foto e áudio: desligado por padrão, e o servidor de produção não sobe com o simulador', () => {
    expect(ConfigService.fromEnv(validEnv()).env.SOFIA_MEDIA_READER).toBe('none');
    expect(() => ConfigService.fromEnv(validEnv({ NODE_ENV: 'production', SOFIA_MEDIA_READER: 'simulador' }))).toThrow(/SOFIA_MEDIA_SIMULATOR_IN_PRODUCTION/u);
  });
});
