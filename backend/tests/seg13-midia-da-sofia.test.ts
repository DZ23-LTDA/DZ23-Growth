import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { SofiaStorageMediaStore } from '../api/src/ai/sofia/enterprise/multimodal/storage-media.store.js';
import { OWNER_COLUMNS, REMOVABLE_KINDS, readKey } from '../api/src/storage/orphans/storage-orphans.js';
import { runStorageOrphansCommand } from '../scripts/storage-orphans.js';

import type { SofiaMediaRegistry } from '../api/src/ai/sofia/enterprise/multimodal/media-registry.js';
import type { StorageService } from '../api/src/storage/index.js';

/* SEG-13: nenhum arquivo é guardado sem dono no banco. O caminho com banco está em seg13-midia-da-sofia.integration.test.ts. */
const source = fileURLToPath(new URL('../api/src', import.meta.url));
const walk = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]));
const media = { bytes: new Uint8Array([1]), mimeType: 'image/png', filename: 'foto.png', sourceProvider: 'meta_whatsapp' as const };
const inbound = { tenantId: 't', companyId: 'c', provider: 'meta_whatsapp', messageId: 'm', contactWaId: '5511988776655', media };

function setup(registry: Partial<SofiaMediaRegistry> = {}) {
  const steps: string[] = [];
  const step = <T>(name: string, value: T) => vi.fn(async () => { steps.push(name); return value; });
  const storage = { putObject: step('gravar', undefined), deleteObject: step('apagar', undefined), createSignedDownloadUrl: vi.fn(async () => 'https://media.example/x') };
  const lines = { open: step('linha', { id: 'a', objectKey: 'chave', ready: false }), ready: step('pronto', true), ...registry };
  const onError = vi.fn();
  return { steps, storage, onError, store: new SofiaStorageMediaStore(storage as unknown as StorageService, lines, onError) };
}

describe('SEG-13: arquivo que o cliente manda à Sofia', () => {
  it('primeiro a linha, depois o arquivo; o que já está guardado não é gravado de novo', async () => {
    const { steps, store } = setup();
    await expect(store.storeInbound(inbound)).resolves.toMatchObject({ objectKey: 'chave' });
    expect(steps).toEqual(['linha', 'gravar', 'pronto']);
    const again = setup({ open: async () => ({ id: 'a', objectKey: 'chave', ready: true }) });
    await expect(again.store.storeInbound(inbound)).resolves.toMatchObject({ objectKey: 'chave' });
    expect(again.steps).toEqual([]);
  });

  it('sem empresa, sem banco ou com o banco recusando a linha, nenhum arquivo é gravado, e a mensagem segue', async () => {
    const refused = setup({ open: async () => { throw new Error('banco fora do ar'); } });
    await expect(refused.store.storeInbound(inbound)).resolves.toBeUndefined();
    expect(refused.onError).toHaveBeenCalledWith('sofia_media_not_stored', expect.any(Error));
    await expect(refused.store.storeInbound({ ...inbound, companyId: undefined })).resolves.toBeUndefined();
    // Sem banco não é falha: nem chega a tentar.
    const quiet = vi.fn();
    await expect(new SofiaStorageMediaStore(refused.storage as unknown as StorageService, undefined, quiet).storeInbound(inbound)).resolves.toBeUndefined();
    expect(quiet).not.toHaveBeenCalled();
    expect(refused.steps).toEqual([]);
  });

  it('apagado enquanto era gravado: o arquivo não fica', async () => {
    const { steps, store } = setup({ ready: async () => false });
    await expect(store.storeInbound(inbound)).resolves.toBeUndefined();
    expect(steps).toEqual(['linha', 'gravar', 'apagar']);
  });
});

describe('SEG-13: todo arquivo guardado tem dono', () => {
  /** Quem grava arquivo, e onde fica a linha dele. Entrou outro? Dê a ele uma linha gravada antes do arquivo e acrescente aqui. */
  const WRITERS: Record<string, string> = {
    'ai/sofia/enterprise/multimodal/storage-media.store.ts': 'tenant_assets e sofia_media_files, antes',
    'assets/asset.service.ts': 'tenant_assets, antes',
    'documents/document.service.ts': 'document_upload_sessions, antes',
    'finance/ledger/titles.service.ts': 'fin_document_attachments, na mesma operação; a sobra de uma queda sai pela varredura',
    'fiscal/archive/archive.service.ts': 'fiscal_document_files, na mesma operação; a repetição usa a mesma chave',
    'fiscal/received/manifestation.service.ts': 'fiscal_document_files, na mesma operação; a repetição usa a mesma chave',
    'fiscal/delivery/batch-export.service.ts': 'fiscal_batch_exports, antes',
    'reports/export/export-jobs.ts': 'repassa para reports/export/export.service.ts',
    'reports/export/export.service.ts': 'report_exports; a sobra da exportação na hora sai pela varredura',
    'service-orders/attachments/attachment.service.ts': 'service_order_attachments; varredura própria (orphan-photos.job.ts)',
    'storage/use-cases/internal-upload.use-case.ts': 'rota interna, que não existe em produção',
  };

  it('só grava arquivo quem está na lista de donos', () => {
    const found = walk(source).filter((file) => file.endsWith('.ts')).filter((file) => /\bputObject\(\{|\bputObject\(input\)|putObject\?\.\(/u.test(readFileSync(file, 'utf8')))
      .map((file) => relative(source, file).replaceAll('\\', '/')).filter((file) => !['storage/storage.service.ts', 'storage/connection/s3-storage.adapter.ts', 'storage/objects/object-storage-client.ts'].includes(file));
    expect(found.sort()).toEqual(Object.keys(WRITERS).sort());
  });

  it('a varredura conhece toda coluna do banco que guarda endereço de arquivo', () => {
    const scripts = join(source, 'database/migration/scripts');
    const columns = new Set<string>();
    for (const file of readdirSync(scripts).filter((name) => name.endsWith('.sql'))) {
      const text = readFileSync(join(scripts, file), 'utf8');
      for (const [, table, body] of text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?(\w+) \(([\s\S]*?)\n\);/gu)) for (const [, column] of body!.matchAll(/^\s+(\w*(?:object|storage)_key)\s+text/gmu)) columns.add(`${table}.${column}`);
      for (const [, table, column] of text.matchAll(/ALTER TABLE (?:ONLY )?(?:public\.)?(\w+)\s+ADD COLUMN (?:IF NOT EXISTS )?(\w*(?:object|storage)_key) text/gu)) columns.add(`${table}.${column}`);
    }
    // Trilhas: guardam o endereço, não são donas do arquivo.
    for (const trail of ['storage_audit_events.object_key', 'ai_memory_audit_events.source_object_key']) columns.delete(trail);
    expect([...columns].sort()).toEqual(OWNER_COLUMNS.map((pair) => pair.join('.')).sort());
  });

  it('chave que não diz a empresa não é de ninguém que se possa conferir, e só três tipos podem sair', () => {
    expect(readKey('tenants/t-1/companies/c-1/sofia-media/2026/x.png')).toMatchObject({ tenantId: 't-1', companyId: 'c-1', kind: 'sofia-media' });
    for (const key of ['x.png', 'tenants/t-1/sofia-media/x.png', '/tenants/t/companies/c/finance/x', 'tenants/t/companies/../finance/x']) expect(readKey(key)).toBeNull();
    expect(REMOVABLE_KINDS).toEqual(['sofia-media', 'finance', 'reports']);
  });

  it('comando incompleto ou sem banco não lê nem apaga', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const argv of [[], ['listar'], ['listar', '--arquivo', 'x', '--confirmo', '1'], ['apagar', '--arquivo', 'x'], ['apagar', '--arquivo', 'x', '--confirmo', '0'], ['apagar', '--arquivo', 'x', '--confirmo', '1', 'y']]) {
      expect(await runStorageOrphansCommand({}, argv)).toBe(1);
      expect(said.mock.lastCall?.[0]).toContain('STORAGE_ORPHANS_USAGE');
    }
    expect(await runStorageOrphansCommand({}, ['listar', '--arquivo', 'x'])).toBe(1);
    expect(said.mock.lastCall?.[0]).toContain('DATABASE_MIGRATION_URL_REQUIRED');
    said.mockRestore();
  });
});
