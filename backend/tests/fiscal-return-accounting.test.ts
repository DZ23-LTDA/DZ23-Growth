import { describe, expect, it } from 'vitest';

import { FiscalAccountingRecorder, InMemoryAccountingEventStore, fiscalAccountingFactId } from '../api/src/accounting-events/index.js';
import { sameReferenceResendReason } from '../api/src/fiscal/events/contingency.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { authorizedOutcome, outcome, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';

/*
 * Junção H3 + E4 + E5: a devolução de venda autorizada pela emissão da D4 grava o AccountingEvent `fiscal.document.returned`
 * (H3) na MESMA transação do efeito financeiro da devolução (E4/H4), uma vez só; e a devolução que não chegou ao emissor é
 * reenviada com a MESMA referência e o MESMO corpo (E5), gravando o evento só quando enfim é autorizada. Emissão real da D4,
 * prévia real da C5, provedor falso, tudo em memória. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-juncao-sintetico', companyId: 'company-juncao-sintetico' };

async function fixture() {
  const events = new InMemoryAccountingEventStore();
  let calculations: ConstructorParameters<typeof FiscalAccountingRecorder>[0]['calculations'] | null = null;
  // O gravador lê o snapshot do cálculo pelo MESMO repositório em memória da emissão (como a junção do app.ts faz).
  const accounting = new FiscalAccountingRecorder({ calculations: { get: (tx, scope, id) => calculations!.get(tx, scope, id) }, events });
  const h = await fiscalReturnHarness(SCOPE, { accounting, requestVault: syntheticRequestVault() });
  calculations = h.calculationSink;
  return { h, events };
}

const returnedEventOf = (events: InMemoryAccountingEventStore, documentId: string) =>
  events.findBySource(undefined, SCOPE, 'fiscal', fiscalAccountingFactId.authorization(documentId));

describe('Junção H3+E4+E5: devolução autorizada vira AccountingEvent', () => {
  it('devolução de 2 de 5 mesas autorizada → fiscal.document.returned uma vez, ligado à nota devolvida; repetir a chave não grava outro', async () => {
    const { h, events } = await fixture();
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    const lines = [{ itemId: mesa!, quantity: '2' }];
    const preview = await h.returns.preview(h.actor(), ref, { lines });
    const first = await h.returns.issue(h.actor(), ref, { lines, previewHash: preview.previewHash, idempotencyKey: 'chave-juncao-devolucao-SINTETICO-01' });
    expect(first.document).toMatchObject({ purpose: 'devolucao', status: 'autorizada', referencedDocumentId: original.id });

    const event = await returnedEventOf(events, first.document.id);
    expect(event).toMatchObject({ type: 'fiscal.document.returned', source: { domain: 'fiscal' }, establishmentId: first.document.establishmentId });
    expect(JSON.stringify(event)).toContain(original.id);
    // Valor em centavos inteiros; a devolução entra com o sinal invertido do faturamento.
    const amounts = event!.lines.map((line) => line.amountCents);
    expect(amounts.every((cents) => Number.isSafeInteger(cents))).toBe(true);
    expect(h.finance.calls).toEqual([expect.objectContaining({ fiscalDocumentId: first.document.id, originalDocumentId: original.id })]);

    const again = await h.returns.issue(h.actor(), ref, { lines, previewHash: preview.previewHash, idempotencyKey: 'chave-juncao-devolucao-SINTETICO-01' });
    expect(again).toMatchObject({ replayed: true, document: { id: first.document.id } });
    const all = (await events.list(undefined, SCOPE, {})).items.filter((item) => item.source.domain === 'fiscal');
    expect(all.map((item) => item.type)).toEqual(['fiscal.document.returned']);
    expect(h.finance.calls).toHaveLength(1);
  });

  it('devolução que não chegou ao emissor: reenvio com a MESMA referência e corpo; o evento só nasce na autorização, uma vez', async () => {
    const { h, events } = await fixture();
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    const lines = [{ itemId: mesa!, quantity: '1' }];
    const preview = await h.returns.preview(h.actor(), ref, { lines });
    const sentBefore = h.provider.issued.length;
    h.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const lost = await h.returns.issue(h.actor(), ref, { lines, previewHash: preview.previewHash, idempotencyKey: 'chave-juncao-devolucao-SINTETICO-02' });
    expect(lost.document.status).toBe('situacao_incerta');
    h.provider.consultScript = () => outcome('erro_envio', {
      providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O emissor não tem documento com esta referência (SINTETICO).' },
    });
    const notFound = await h.issuance.refresh(h.actor(), lost.document.id);
    expect(notFound.status).toBe('erro_envio');
    expect(sameReferenceResendReason(notFound)).toBe('nao_localizada');
    expect(await returnedEventOf(events, lost.document.id)).toBeNull();

    h.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const resent = await h.issuance.retryAfterRejection(h.actor(), lost.document.id, {
      previewHash: lost.document.previewHash, idempotencyKey: 'chave-juncao-devolucao-SINTETICO-02-reenvio',
    });
    expect(resent.document).toMatchObject({ id: lost.document.id, reference: lost.document.reference, status: 'autorizada', purpose: 'devolucao' });
    const sent = h.provider.issued.slice(sentBefore);
    expect(sent.map((call) => call.reference)).toEqual([lost.document.reference, lost.document.reference]);
    expect(sent[1]!.document).toEqual(sent[0]!.document);

    expect(await returnedEventOf(events, lost.document.id)).toMatchObject({ type: 'fiscal.document.returned' });
    const fiscalEvents = (await events.list(undefined, SCOPE, {})).items.filter((item) => item.source.domain === 'fiscal');
    expect(fiscalEvents).toHaveLength(1);
    expect(h.finance.calls.filter((call) => call.fiscalDocumentId === lost.document.id)).toHaveLength(1);
  });
});
