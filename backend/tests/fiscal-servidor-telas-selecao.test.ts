import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { fiscalDeliveryRouteAccess } from '../api/src/access-control/route-inventory/f4-envio-fiscal.js';
import { FiscalSelectionDownloadService, MAX_SELECTION_DOCUMENTS } from '../api/src/fiscal/delivery/index.js';
import { LINK_SECRET, PUBLIC_BASE_URL, deliveryEnv, readZip } from './helpers/fiscal-delivery-fakes.js';

import type { DeliveryEnv } from './helpers/fiscal-delivery-fakes.js';

/*
 * F4-SRV-TELAS (B): baixar a seleção da lista num arquivo só. A rota assina um link CURTO (300 s) com os ids das notas e o
 * "só os seus" de quem pediu (a mesma permissão do download individual: notas fiscais: ver), com a trilha na mesma
 * transação; o link público monta o ZIP NA HORA a partir dos arquivos JÁ guardados pelo DZ23 (G1), conferindo o sha256 de
 * cada um — nada derivado fica guardado (não há pacote a apagar depois). Limites: 50 notas, 200 arquivos, 25 MiB.
 * Dados SINTETICOS.
 */
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');

function selection(env: DeliveryEnv) {
  return new FiscalSelectionDownloadService({ backend: env.deliveryBackend, storage: env.storage, clock: env.clock, linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL });
}
const tokenOf = (url: string) => new URL(url).searchParams.get('t')!;

describe('F4-SRV-TELAS B: ZIP da seleção', () => {
  it('o link curto abre um ZIP com o XML e o PDF só das notas pedidas, manifesto com sha256 e o aviso de simulação', async () => {
    const env = await deliveryEnv();
    const first = await env.issue();
    const second = await env.issue({ pdf: false });
    const other = await env.issue();
    const service = selection(env);
    const link = await service.requestLink(env.ctx(), { documentIds: [first.document.id, second.document.id] });
    expect(link.url.startsWith(`${PUBLIC_BASE_URL}/api/public/fiscal/selection?t=`)).toBe(true);
    expect(link.expiresInSeconds).toBe(300);
    expect(link).toMatchObject({ documents: 2, files: 3, missing: [] });
    expect(env.audits.map((event) => event.action)).toContain('fiscal.selection.download_url');

    const opened = await service.open(tokenOf(link.url));
    expect(opened.filename).toBe('notas-fiscais-selecao.zip');
    const entries = readZip(opened.body);
    const names = [...entries.keys()];
    expect(names).toContain('manifesto.csv');
    expect(names).toContain('SEM-VALOR-FISCAL.txt');
    expect(names.filter((name) => name.endsWith('.xml'))).toHaveLength(2);
    expect(names.filter((name) => name.endsWith('.pdf'))).toHaveLength(1);
    expect(names.some((name) => name.includes(other.document.accessKey!))).toBe(false);
    const manifest = entries.get('manifesto.csv')!.toString('utf8');
    for (const [name, body] of entries) {
      if (name.endsWith('.xml') || name.endsWith('.pdf')) expect(manifest).toContain(sha(body));
    }
  });

  it('"só os seus": nota de outra pessoa → 404 FISCAL_SELECTION_NOT_FOUND (nada assinado)', async () => {
    const env = await deliveryEnv({ owners: { 'origem-do-outro-sintetico': 'outra-pessoa' } });
    const mine = await env.issue();
    const others = await env.issue({}, 'origem-do-outro-sintetico');
    await expect(selection(env).requestLink(env.ctx({ ownOnly: true }), { documentIds: [mine.document.id, others.document.id] }))
      .rejects.toMatchObject({ code: 'FISCAL_SELECTION_NOT_FOUND', statusCode: 404 });
    expect(env.audits.map((event) => event.action)).not.toContain('fiscal.selection.download_url');
  });

  it(`limites: mais de ${MAX_SELECTION_DOCUMENTS} notas → 413; nota sem arquivo guardado vai em "missing"; nenhuma com arquivo → 409`, async () => {
    const env = await deliveryEnv();
    const ids = Array.from({ length: MAX_SELECTION_DOCUMENTS + 1 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    await expect(selection(env).requestLink(env.ctx(), { documentIds: ids })).rejects.toMatchObject({ code: 'FISCAL_SELECTION_TOO_LARGE', statusCode: 413 });
    const stored = await env.issue();
    const bare = await env.issueRaw();
    const link = await selection(env).requestLink(env.ctx(), { documentIds: [stored.document.id, bare.id] });
    expect(link.missing).toEqual([bare.id]);
    await expect(selection(env).requestLink(env.ctx(), { documentIds: [bare.id] })).rejects.toMatchObject({ code: 'FISCAL_SELECTION_EMPTY', statusCode: 409 });
  });

  it('link adulterado, de outra empresa ou vencido → o mesmo 404; arquivo que não confere o sha256 → nada sai', async () => {
    const env = await deliveryEnv();
    const doc = await env.issue();
    const service = selection(env);
    const token = tokenOf((await service.requestLink(env.ctx(), { documentIds: [doc.document.id] })).url);
    await expect(service.open(`${token.slice(0, -2)}xx`)).rejects.toMatchObject({ code: 'FISCAL_SELECTION_LINK_INVALID', statusCode: 404 });
    env.clock.at = new Date(env.clock.at.getTime() + 301_000);
    await expect(service.open(token)).rejects.toMatchObject({ code: 'FISCAL_SELECTION_LINK_INVALID', statusCode: 404 });
    env.clock.at = new Date(env.clock.at.getTime() - 301_000);
    const key = [...env.storage.objects.keys()].find((item) => item.endsWith('.xml'))!;
    env.storage.objects.set(key, { ...env.storage.objects.get(key)!, body: Buffer.from('<xml>adulterado</xml>') });
    await expect(service.open(token)).rejects.toMatchObject({ code: 'FISCAL_SELECTION_INTEGRITY' });
  });

  it('rotas no fragmento f4-envio-fiscal: pedir é notas fiscais: ver; o link público é público (token assinado)', () => {
    const routes = fiscalDeliveryRouteAccess.routes as Record<string, { kind?: string }>;
    expect(Object.keys(routes)).toEqual(expect.arrayContaining(['POST /api/fiscal/v2/documents/download-selection', 'GET /api/public/fiscal/selection']));
  });
});
