import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { currentRecordGuard, runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { RecordGuard, TECHNICAL_TABLES, guardedStatus } from '../api/src/database/record-guard.js';
import { isDatabaseReadOnly, runReadOnly } from '../api/src/database/read-only.js';
import { OmnichannelOutboxWorker } from '../api/src/omnichannel/index.js';
import { leavingRouter } from '../api/src/payments/payment-router.js';
import { leavingPort, markLeaving, markQueued } from '../api/src/security/leaving-port.js';

/* F7-FIX-K4C (A1) e F7-FIX-K4E (B2, B5 e B7): a porta e a fila marcam a saída, e não a ficha nem a rota. */
const src = fileURLToPath(new URL('../api/src/', import.meta.url));
const files = readdirSync(src, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.ts')).map((entry) => relative(src, join(entry.parentPath, entry.name)).split(sep).join('/'));
const textOf = (file: string) => readFileSync(join(src, file), 'utf8');
const under = <T>(guard: RecordGuard, work: () => Promise<T>) => runWithAuditOrigin(async (mark) => { mark({ connectionId: 'c', clientName: 'SINTETICO', functionKey: 'prova', operationId: null }, guard); return work(); });
const guardOf = (sendsOut: boolean) => { const problems: string[] = []; return { problems, guard: new RecordGuard({ tenantId: 't', companyId: 'e' }, [], { sendsOut, onProblem: (problem, detail) => problems.push(`${problem}:${detail}`) }) }; };

class Provider {
  #sent: string[] = [];
  readonly id = 'prova';
  async send(what: string) { this.#sent.push(what); return this.#sent.length; }
  verify() { return this.#sent.length; }
  get sent() { return this.#sent; }
}

describe('F7-FIX-K4C: as portas de saída', () => {
  it('fora de uma ação confirmada a porta é a mesma', async () => {
    const provider = new Provider();
    const port = leavingPort('prova', provider, ['verify']);
    expect([port.id, await port.send('a'), port.verify(), port.sent, port instanceof Provider]).toEqual(['prova', 1, 1, ['a'], true]);
    await expect(markLeaving('prova')).resolves.toBeUndefined();
  });

  const claiming = (claim: () => Promise<boolean>) => new RecordGuard({ tenantId: 't', companyId: 'e' }, [], { sendsOut: true, claim });

  it('K4H: antes de cada saída o pedido é conferido no banco; não é mais dela, ou o banco não respondeu: não sai', async () => {
    const provider = new Provider();
    const port = leavingPort('prova', provider);
    const answers = [true, true, false];
    const guard = claiming(async () => answers.shift()!);
    await under(guard, async () => {
      await port.send('a'); await port.send('b');
      await expect(port.send('c')).rejects.toMatchObject({ code: 'OPERATION_STOPPED' });
    });
    // A primeira já saiu: a rota ainda registra o que houve com ela.
    expect([provider.sent, guard.refused, guardedStatus(guard, 409)?.status]).toEqual([['a', 'b'], undefined, 500]);
    for (const [claim, code] of [[async () => false, 'OPERATION_STOPPED'], [async () => { throw new Error('caiu'); }, 'OPERATION_STOPPED'], [async () => { throw Object.assign(new Error('embrulho'), { cause: { code: '55P03' } }); }, 'OPERATION_RECORD_BUSY']] as const) {
      const lost = claiming(claim);
      await under(lost, async () => { await expect(port.send('d')).rejects.toMatchObject({ code }); await expect(port.send('d')).rejects.toMatchObject({ code }); });
      expect([lost.out, lost.left, guardedStatus(lost, 200)?.status]).toEqual([undefined, false, 409]);
    }
    expect(provider.sent).toEqual(['a', 'b']);
  });

  it('K4H: quem esperava desistiu, ou o processo parou, enquanto o banco respondia: não sai', async () => {
    const provider = new Provider();
    const port = leavingPort('prova', provider);
    let guard: RecordGuard = claiming(async () => { guard.abandon(); return true; });
    await under(guard, async () => { await expect(port.send('a')).rejects.toMatchObject({ code: 'OPERATION_STOPPED' }); });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValue(now + 61_000);
    guard = claiming(async () => true);
    try { await under(guard, async () => { await expect(port.send('a')).rejects.toMatchObject({ code: 'OPERATION_STOPPED' }); }); } finally { clock.mockRestore(); }
    expect(provider.sent).toEqual([]);
  });

  it('K4H: perguntar ao emissor o que ele sabe fazer usa a rede, e não é uma saída da ação', async () => {
    const server = createServer((_request, answer) => { answer.end('ok'); }).listen(0, '127.0.0.1');
    await new Promise((ready) => { server.once('listening', ready); });
    const ask = async () => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).text();
    const { guard, problems } = guardOf(true);
    const port = leavingPort('prova', { capabilities: ask, issue: ask }, ['capabilities']);
    try {
      await under(guard, async () => { expect(await port.capabilities()).toBe('ok'); expect(currentRecordGuard()).toBe(guard); });
      expect([guard.out, guard.doubt, problems]).toEqual([undefined, false, []]);
      await under(guard, port.issue);
      expect(guard.out).toBe('prova');
    } finally { server.closeAllConnections(); server.close(); }
  });

  it('vigia: a ação de verdade sempre leva a conferência da saída, e ninguém marca a saída sem esperar', () => {
    expect(textOf('function-catalog/prepare.service.ts')).toMatch(/new RecordGuard\([^;]*claim: \(\) => this\.repository\.leave\(/u);
    expect(files.filter((file) => /new RecordGuard\(/u.test(textOf(file)))).toEqual(['function-catalog/prepare.service.ts']);
    for (const file of files.filter((name) => name !== 'security/leaving-port.ts')) for (const line of textOf(file).split('\n').filter((text) => /markLeaving\(/u.test(text))) expect(line, file).toMatch(/await markLeaving\(/u);
  });

  it('sem a ficha avisar, não sai; avisando, sai marcado; o que é local não conta', async () => {
    const provider = new Provider();
    const port = leavingPort('prova', provider, ['verify']);
    const silent = guardOf(false);
    await under(silent.guard, async () => { expect(port.verify()).toBe(0); await expect(port.send('a')).rejects.toMatchObject({ code: 'OPERATION_CARD_INVALID' }); });
    expect([provider.sent, silent.problems, guardedStatus(silent.guard, 500)?.status]).toEqual([[], ['terceiro:prova'], 409]);
    const told = guardOf(true);
    await under(told.guard, () => port.send('b'));
    expect([provider.sent, told.guard.out, told.problems]).toEqual([['b'], 'prova', []]);
    for (const status of [400, 404, 409, 500, 503]) expect(guardedStatus(told.guard, status), String(status)).toMatchObject({ status: 500, body: { error: { code: 'OPERATION_OUTSIDE_UNKNOWN' } } });
    expect(guardedStatus(told.guard, 200)).toBeUndefined();
  });

  it('quem desistiu fecha a porta; quem já falou com alguém não consegue dizer que nada aconteceu', async () => {
    const port = leavingPort('prova', new Provider());
    const early = guardOf(true).guard;
    expect(early.abandon()).toBe(true);
    await under(early, async () => { await expect(port.send('a')).rejects.toMatchObject({ code: 'OPERATION_STOPPED' }); });
    const late = guardOf(true).guard;
    await under(late, () => port.send('a'));
    expect(late.abandon()).toBe(false);
  });

  const INSERTED = new Map([['public.inbox_messages', { inserted: 1, updated: 0, deleted: 0 }]]);

  it('o que entra na fila conta como saída quando o banco aceita; desfeito, nada saiu; sem a ficha avisar, não entra', async () => {
    const silent = guardOf(false);
    await under(silent.guard, async () => { expect(() => { markQueued('mensagem'); }).toThrow(expect.objectContaining({ code: 'OPERATION_CARD_INVALID' })); });
    expect(silent.problems).toEqual(['terceiro:mensagem']);
    const kept = guardOf(true).guard;
    await under(kept, async () => { markQueued('mensagem'); });
    expect(kept.out).toBeUndefined();
    kept.commit(INSERTED)('aceito');
    expect([kept.out, guardedStatus(kept, 409)?.status, guardedStatus(kept, 200)]).toEqual(['mensagem', 500, undefined]);
    const undone = guardOf(true).guard;
    await under(undone, async () => { markQueued('mensagem'); });
    undone.commit(INSERTED)('desfeito');
    expect([undone.out, undone.left, guardedStatus(undone, 409)]).toEqual([undefined, false, undefined]);
    expect(() => { markQueued('mensagem'); }).not.toThrow();
  });

  it('a rota diz que falhou, ou que deu certo, e ninguém sabe se o banco gravou: "incerto"', () => {
    const waiting = guardOf(true).guard;
    const settled = waiting.commit(INSERTED);
    expect([guardedStatus(waiting, 409)?.status, guardedStatus(waiting, 503)?.status]).toEqual([500, 500]);
    settled('sem resposta');
    expect([waiting.left, guardedStatus(waiting, 409)?.status, guardedStatus(waiting, 200)?.status]).toEqual([true, 500, 500]);
  });

  it('a fila do atendimento roda fora da ação que a acordou: sem a trava, sem a origem e sem o somente leitura dela', async () => {
    const seen: unknown[] = [];
    const look = (where: string) => { seen.push([where, currentRecordGuard(), isDatabaseReadOnly()]); };
    const record = { id: 'o', tenantId: 't', companyId: 'e', leaseToken: 'l', correlationId: 'c', attempts: 0, effect: 'outbound_send' };
    const waiting = [record];
    const worker = new OmnichannelOutboxWorker({ claimOutbox: async () => { look('pega'); return waiting.splice(0); }, completeOutbox: async () => { look('conclui'); return true; }, renewOutbox: async () => true, failClaimedOutbox: async () => 'retry' } as never, async () => { look('envia'); }, { workerId: 'prova' });
    await under(guardOf(false).guard, () => runReadOnly('estrito', () => worker.runOnce({ tenantId: 't', companyId: 'e' })));
    expect(seen).toEqual([['pega', undefined, false], ['envia', undefined, false], ['conclui', undefined, false], ['pega', undefined, false]]);
  });

  it('o roteador das cobranças entrega todo provedor marcado', async () => {
    const provider = { id: 'simulador', cancelCharge: async () => undefined, verifyWebhook: () => [] };
    const found = { key: 'stripe', simulated: true, provider, release: async () => undefined };
    const router = leavingRouter({ forKind: async () => provider, byId: async () => provider, partner: async () => provider, pixAutomatico: async () => ({ cancelMandate: async () => undefined }), resolve: async () => found, resolveByKey: async () => found } as never) as never as Record<string, (...args: unknown[]) => Promise<Record<string, never>>>;
    for (const name of ['forKind', 'byId', 'partner', 'pixAutomatico', 'resolve', 'resolveByKey']) {
      const { guard } = guardOf(false);
      await under(guard, async () => {
        const answer = await router[name]!({}, 'pix');
        const port = (answer.provider ?? answer) as unknown as Record<string, () => Promise<void>>;
        await expect((port.cancelCharge ?? port.cancelMandate)!(), name).rejects.toMatchObject({ code: 'OPERATION_CARD_INVALID' });
      });
    }
  });

  it('vigia: conexão que não é HTTP só existe onde se conhece', () => {
    // HTTP é visto por baixo, em qualquer arquivo (`audit-origin.ts`). O resto precisa estar aqui, com o motivo.
    const known: Record<string, string> = {
      'integration-connections/email-integration.consumer.ts': 'SMTP: marcado em createPinnedSmtpTransport',
      'fiscal/certificates/pfx-metadata.ts': 'abre o certificado numa ligação em memória, dentro do processo',
      'redis/connection/redis-client.adapter.ts': 'o Redis do próprio DZ23',
      'routes/platform/provider-egress.health.ts': 'saúde da rede, rota da plataforma: nenhuma conexão a alcança',
    };
    const raw = /from ['"](?:nodemailer|redis|ioredis|ws|node:dgram|ssh2[^'"]*|imapflow)['"]|\b(?:tls|net)\.(?:connect|createConnection|Socket)\b|import \{[^}]*\b(?:connect|createConnection|Socket)\b[^}]*\} from ['"]node:(?:tls|net)['"]/u;
    expect(files.filter((file) => raw.test(textOf(file))).sort()).toEqual(Object.keys(known).sort());
    expect(textOf('integration-connections/email-integration.consumer.ts')).toMatch(/async function createPinnedSmtpTransport\([^{]*\{\s*await markLeaving\("e-mail"\);/u);
  });

  it('vigia: os pontos que criam ou usam um provedor passam pela porta', () => {
    for (const file of ['payments/payment-router.ts', 'payments/batches/batches.service.ts', 'banking/dda/dda.service.ts', 'banking/open-finance/index.ts', 'fiscal/providers/registry.ts', 'marketplaces/index.ts', 'pos/tef/tef-simulator.adapter.ts', 'credit/index.ts', 'dunning/dunning.job.ts', 'sales/quote-share.service.ts']) expect(textOf(file), file).toContain('leavingPort(');
    for (const file of ['payments/charges/charges.service.ts', 'payments/mandates/mandates.service.ts']) expect(textOf(file), file).toContain('leavingRouter(options.router)');
  });

  it('vigia: quem põe na fila de envio do atendimento marca a porta antes', () => {
    const queues = files.filter((file) => /effect: '(?:outbound_send)'/u.test(textOf(file)) && /\.insert\(inboxChannelOutbox\)|\.outbox\.push\(/u.test(textOf(file)));
    expect(queues).toEqual(expect.arrayContaining(['omnichannel/drizzle-omnichannel.repository.ts']));
    for (const file of queues) {
      const sends = textOf(file).match(/effect: 'outbound_send', status: 'pending'/gu) ?? [];
      expect(textOf(file).match(/markQueued\('mensagem'\)/gu) ?? [], file).toHaveLength(sends.length);
    }
  });

  it('a lista das tabelas técnicas é curta, e cada uma diz por que não é dado da empresa', () => {
    expect(Object.keys(TECHNICAL_TABLES).length).toBeLessThanOrEqual(12);
    for (const [table, why] of Object.entries(TECHNICAL_TABLES)) { expect(table).toMatch(/^[a-z_0-9]+\.[a-z_0-9]+$/u); expect(why.length, table).toBeGreaterThan(20); }
  });
});
