import { describe, expect, it, vi } from 'vitest';

import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { authorizedOutcome, outcome } from './helpers/fiscal-issuance-fakes.js';
import { salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';

// A nota nova de venda de 2026 sem linha que a libere, diga o arquivo entregue o que disser.
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => (await import('./helpers/r27-nota-tardia.js')).comNotaTardia(await original(), []));

/*
 * Cupom da venda do caixa de 31/12/2026 que precisa ir de novo ao emissor em 2027: para a trava da Reforma vale o dia em que a nota foi emitida, o da
 * primeira transmissão, que continua escrito nela. Nota nova de venda antiga segue a regra da operação anterior. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-virada', companyId: 'company-SINTETICO-virada' };
const ORIGEM = { kind: 'pdv' as const, id: '44444444-4444-4444-8444-444444444444' };
const naoTem = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'SINTETICO' } });
const horaDe = (chamada: { document: unknown }) => (chamada.document as { identificacao: { dhEmi: string } }).identificacao.dhEmi;

/** Cupom transmitido às `emitido` (hora de Brasília), com a resposta perdida; a consulta, uma hora depois, diz que o emissor não o tem. */
async function perdido(emitido: string) {
  let agora = new Date(`${emitido}-03:00`);
  const h = await salesFiscalHarness(SCOPE, { now: () => agora });
  await h.posSale(ORIGEM.id, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 10_000 }]);
  let chave = 0;
  const previa = () => h.service.preview(h.actor(), ORIGEM, { type: 'nfce' });
  const emitir = async () => h.service.issue(h.actor(), ORIGEM, { type: 'nfce', previewHash: (await previa()).previewHash, idempotencyKey: `chave-virada-${++chave}-SINTETICO` });
  h.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
  const { document } = await emitir();
  const as = (hora: string) => { agora = new Date(`${hora}-03:00`); };
  const consultar = async (hora: string) => { as(hora); await h.issuance.refresh(h.actor(), document.id); };
  h.provider.consultScript = naoTem;
  h.provider.issueScript = (_reference, type) => authorizedOutcome(type);
  return { h, document, previa, emitir, as, consultar };
}

describe('cupom de 2026 reenviado em 2027', () => {
  it('sai com a mesma referência e a data de emissão de 2026, e a prévia deixa confirmar', async () => {
    const { h, document, previa, emitir, consultar } = await perdido('2026-12-31T23:30:00');
    await consultar('2027-01-01T00:40:00');
    expect(await previa()).not.toHaveProperty('blocked');
    const { document: reenviada } = await emitir();
    expect(reenviada).toMatchObject({ id: document.id, reference: document.reference, attempt: 1, status: 'autorizada' });
    expect(h.provider.issued).toHaveLength(2);
    expect(h.provider.issued[1]!.document).toEqual(h.provider.issued[0]!.document);
    expect(horaDe(h.provider.issued[1]!)).toBe('2026-12-31T23:30:00-03:00');
  });

  it('no mesmo ano a hora do cupom é a do reenvio', async () => {
    const { h, emitir, consultar } = await perdido('2026-12-31T20:00:00');
    await consultar('2026-12-31T21:10:00');
    await emitir();
    expect(horaDe(h.provider.issued[1]!)).toBe('2026-12-31T21:10:00-03:00');
  });

  it('em contingência no emissor, a autorização de 2027 entra pela consulta', async () => {
    const { h, document, consultar } = await perdido('2026-12-31T23:30:00');
    h.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    await consultar('2027-01-01T09:00:00');
    expect(await h.issuance.get(h.actor(), document.id)).toMatchObject({ status: 'autorizada', attempt: 1 });
    expect(h.provider.issued).toHaveLength(1);
  });

  it('por outra conexão do emissor não é reenvio: seria nota nova de 2027 e segue a regra da operação anterior', async () => {
    const { h, emitir, consultar } = await perdido('2026-12-31T23:30:00');
    await consultar('2027-01-01T00:40:00');
    (h.providers as { connectionRef?: string }).connectionRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
    await expect(emitir()).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', details: { issuedOn: '2027-01-01' } });
    expect(h.provider.issued).toHaveLength(1);
  });

  it('por outra conexão, com a venda antiga liberada: a decisão final também pergunta pelo dia de hoje, com o emissor que vai receber a nota', async () => {
    const { h, emitir, consultar } = await perdido('2026-12-31T23:30:00');
    await consultar('2027-01-01T00:40:00');
    const check = vi.fn(productionReleaseGates.check);
    (h.issuance as unknown as { releaseGates: ReleaseGates }).releaseGates = { ...productionReleaseGates, screen: () => ({ open: true }), check };
    (h.providers as { connectionRef?: string }).connectionRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
    await expect(emitir()).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', details: { issuedOn: '2027-01-01' } });
    expect(check.mock.calls.map(([pergunta]) => pergunta)).toMatchObject([{ issuedOn: '2027-01-01', environment: 'simulacao' }]);
    expect(h.provider.issued).toHaveLength(1);
  });

  it('nota nova de venda de 2026 continua na regra da operação anterior', async () => {
    const { h, previa, as } = await perdido('2026-12-31T23:30:00');
    const outra = { kind: 'pdv' as const, id: '55555555-5555-4555-8555-555555555555' };
    await h.posSale(outra.id, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 10_000 }]);
    as('2027-01-01T00:40:00');
    const semNota = await h.service.preview(h.actor(), outra, { type: 'nfce' });
    expect(semNota).toMatchObject({ blocked: true });
    await expect(h.service.issue(h.actor(), outra, { type: 'nfce', previewHash: semNota.previewHash, idempotencyKey: 'chave-virada-outra-SINTETICO' }))
      .rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED' });
    expect(h.provider.issued).toHaveLength(1);
    // Antes da resposta do emissor, a nota ainda pode ter saído: nada abre.
    expect(await previa()).toMatchObject({ blocked: true });
  });
});

describe('cupom recusado por chegar atrasado à SEFAZ (704)', () => {
  const atrasado = () => outcome('rejeitada', { rejection: { code: '704', message: 'Rejeição: NFC-e com Data-Hora de emissão atrasada' } });

  it('de 2026, em 2027: a nota diz que a norma não responde, o que não fazer e quem procurar; nada sai de novo', async () => {
    const { h, document, emitir, consultar } = await perdido('2026-12-31T23:30:00');
    await consultar('2027-01-01T00:40:00');
    h.provider.issueScript = atrasado;
    expect((await emitir()).document).toMatchObject({ status: 'rejeitada' });
    const { lateReceipt } = await h.issuance.get(h.actor(), document.id);
    expect(lateReceipt).toMatchObject({ canReissue: false, title: 'Este cupom precisa do contador' });
    const texto = lateReceipt!.steps.join(' ');
    expect(texto).toMatch(/Não achamos norma/u);
    expect(texto).toMatch(/contador/u);
    expect(texto).toMatch(/Não refaça este cupom em contingência com o mesmo número/u);
    expect(texto).toMatch(/dia 10 do mês seguinte/u);
    expect(texto).toMatch(/ainda não tem tela para inutilizar/u);
    expect(lateReceipt!.sources.map((source) => source.url)).toEqual(['https://www.confaz.fazenda.gov.br/legislacao/ajustes/2016/AJ_019_16', expect.stringContaining('nfe.fazenda.gov.br')]);
    await expect(emitir()).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED' });
    expect(h.provider.issued).toHaveLength(2);
  });

  it('com a emissão aberta: explica o atraso e deixa emitir de novo com a hora do envio', async () => {
    const { h, document, emitir, consultar } = await perdido('2026-12-30T20:00:00');
    await consultar('2026-12-30T21:10:00');
    h.provider.issueScript = atrasado;
    await emitir();
    const { lateReceipt } = await h.issuance.get(h.actor(), document.id);
    expect(lateReceipt).toMatchObject({ canReissue: true, title: 'Cupom recusado por chegar atrasado' });
    const texto = lateReceipt!.steps.join(' ');
    expect(texto).toMatch(/Emita de novo/u);
    expect(texto).toMatch(/dia 10 do mês seguinte/u);
    expect(texto).not.toMatch(/Não achamos norma|precisa do contador/u);
    h.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    expect((await emitir()).document).toMatchObject({ status: 'autorizada', attempt: 2 });
    expect(horaDe(h.provider.issued[2]!)).toBe('2026-12-30T21:10:00-03:00');
    // Com o cupom novo autorizado, a nota recusada não orienta mais nada.
    expect(await h.issuance.get(h.actor(), document.id)).not.toHaveProperty('lateReceipt');
  });

  it.each([['2027-01-01T09:00:00', 'com a venda travada'], ['2026-12-31T23:50:00', 'com a emissão aberta']])('em contingência (%s, %s): refazer com o mesmo número, sem inutilizar nem emitir outro', async (hora) => {
    const { h, document, consultar } = await perdido('2026-12-31T22:30:00');
    h.provider.consultScript = () => outcome('em_contingencia', { raw: { contingencia_offline: true } });
    await consultar('2026-12-31T22:45:00');
    h.provider.consultScript = atrasado;
    await consultar(hora);
    const { status, lateReceipt } = await h.issuance.get(h.actor(), document.id);
    expect(status).toBe('rejeitada');
    expect(lateReceipt).toMatchObject({ canReissue: false, title: 'Cupom de contingência recusado por chegar atrasado' });
    const texto = lateReceipt!.steps.join(' ');
    expect(texto).toMatch(/com o mesmo número e a mesma série/u);
    expect(texto).toMatch(/código 150/u);
    expect(texto).toMatch(/Não inutilize/u);
    expect(texto).not.toMatch(/Não achamos norma|Emita de novo|dia 10/u);
  });

  it('reenviado como emissão normal depois da contingência: vale a orientação da emissão normal', async () => {
    const { h, document, emitir, consultar } = await perdido('2026-12-31T20:00:00');
    h.provider.consultScript = () => outcome('em_contingencia', { raw: { contingencia_offline: true } });
    await consultar('2026-12-31T20:15:00');
    h.provider.consultScript = () => outcome('situacao_incerta');
    await consultar('2026-12-31T20:30:00');
    h.provider.consultScript = naoTem;
    await consultar('2026-12-31T21:20:00');
    h.provider.issueScript = atrasado;
    await emitir();
    expect((await h.issuance.get(h.actor(), document.id)).lateReceipt).toMatchObject({ canReissue: true });
  });

  it('outra recusa não traz a orientação do atraso', async () => {
    const { h, document, emitir, consultar } = await perdido('2026-12-30T20:00:00');
    await consultar('2026-12-30T21:10:00');
    h.provider.issueScript = () => outcome('rejeitada', { rejection: { code: '539', message: 'SINTETICO' } });
    await emitir();
    expect(await h.issuance.get(h.actor(), document.id)).not.toHaveProperty('lateReceipt');
  });
});
