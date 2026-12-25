import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { RecordGuard, TECHNICAL_TABLES, guardedStatus } from '../api/src/database/record-guard.js';
import { leavingRouter } from '../api/src/payments/payment-router.js';
import { leavingPort, markLeaving } from '../api/src/security/leaving-port.js';

/* F7-FIX-K4C (A1): a porta marca a saída, e não a ficha nem a rota. */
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
    expect(() => { markLeaving('prova'); }).not.toThrow();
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
    expect(textOf('integration-connections/email-integration.consumer.ts')).toMatch(/async function createPinnedSmtpTransport\([^{]*\{\s*markLeaving\("e-mail"\);/u);
  });

  it('vigia: os pontos que criam ou usam um provedor passam pela porta', () => {
    for (const file of ['payments/payment-router.ts', 'payments/batches/batches.service.ts', 'banking/dda/dda.service.ts', 'banking/open-finance/index.ts', 'fiscal/providers/registry.ts', 'marketplaces/index.ts', 'pos/tef/tef-simulator.adapter.ts', 'credit/index.ts', 'dunning/dunning.job.ts', 'sales/quote-share.service.ts']) expect(textOf(file), file).toContain('leavingPort(');
    for (const file of ['payments/charges/charges.service.ts', 'payments/mandates/mandates.service.ts']) expect(textOf(file), file).toContain('leavingRouter(options.router)');
  });

  it('a lista das tabelas técnicas é curta, e cada uma diz por que não é dado da empresa', () => {
    expect(Object.keys(TECHNICAL_TABLES).length).toBeLessThanOrEqual(12);
    for (const [table, why] of Object.entries(TECHNICAL_TABLES)) { expect(table).toMatch(/^[a-z_0-9]+\.[a-z_0-9]+$/u); expect(why.length, table).toBeGreaterThan(20); }
  });
});
