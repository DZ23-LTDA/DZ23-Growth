import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { RecordGuard } from '../api/src/database/record-guard.js';
import { EXTERNAL_EFFECTS, outsideGuarantee, outsideProblem } from '../api/src/function-catalog/external-effects.js';
import { AVISAR, CONVERTER, EMITIR, PAGAR } from './helpers/f7-fichas-acao.js';

/* F7-FIX-K4G: o que sai do DZ23 só pode ser ligado com garantia de não sair duas vezes; e toda gravação de uma ação passa pela mesma conferência. */
const src = fileURLToPath(new URL('../api/src/', import.meta.url));
const files = readdirSync(src, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.ts')).map((entry) => relative(src, join(entry.parentPath, entry.name)).split(sep).join('/'));
const textOf = (file: string) => readFileSync(join(src, file), 'utf8');

describe('F7-FIX-K4G: efeitos fora do DZ23', () => {
  it('toda rota da tabela existe, e cada linha diz quem recebe e por quê', () => {
    for (const [route, { to, why }] of Object.entries(EXTERNAL_EFFECTS)) {
      expect(ROUTE_ACCESS_INVENTORY, route).toHaveProperty([route]);
      expect(route).not.toMatch(/^GET /u);
      expect([to.length > 5, why.length > 20], route).toEqual([true, true]);
    }
  });

  it('sem garantia, a ficha é recusada; com garantia, precisa avisar a pessoa; fora da tabela, não pode dizer que sai', () => {
    expect(outsideProblem(EMITIR)).toBeUndefined();
    expect(outsideProblem(CONVERTER)).toBeUndefined();
    expect(outsideProblem(AVISAR)).toMatch(/não pode ser ligada: .*e-mail/u);
    expect(outsideProblem(PAGAR)).toMatch(/não pode ser ligada: o banco/u);
    expect(outsideProblem({ route: EMITIR.route })).toContain('sendsOut');
    expect(outsideProblem({ route: CONVERTER.route, sendsOut: 'um aviso' })).toContain('external-effects.ts');
    expect([outsideGuarantee(EMITIR.route), outsideGuarantee('POST /api/inbox/conversations/:id/messages'), outsideGuarantee(CONVERTER.route), outsideGuarantee('constructor')]).toEqual(['chave', 'fila', undefined, undefined]);
  });

  it('nenhuma rota sem garantia passa, diga a ficha o que disser', () => {
    const routes = Object.entries(EXTERNAL_EFFECTS).filter(([, { guarantee }]) => guarantee === 'nenhuma').map(([route]) => route as typeof AVISAR.route);
    expect(routes.length).toBeGreaterThan(20);
    for (const route of routes) for (const sendsOut of [undefined, 'um aviso']) expect(outsideProblem({ route, ...(sendsOut ? { sendsOut } : {}) }), route).toContain('não pode ser ligada');
  });

  it('a fila não deixa sair direto, e a chave só depois de uma gravação que valeu', async () => {
    const guardOf = (outside: 'fila' | 'chave' | 'nenhuma') => new RecordGuard({ tenantId: 't', companyId: 'e' }, [], { untilWrite: true, sendsOut: true, outside });
    const wrote = new Map([['public.fiscal_documents_v2', { inserted: 1, updated: 0, deleted: 0 }]]);
    for (const [outside, before, after] of [['fila', false, false], ['chave', false, true], ['nenhuma', true, true]] as const) {
      const leaves = (guard: RecordGuard) => guard.leaving('prova').then(() => true, () => false);
      const registered = guardOf(outside);
      registered.commit(wrote)('aceito');
      expect([await leaves(guardOf(outside)), await leaves(registered)], outside).toEqual([before, after]);
      // Já saiu sem poder: não dá para desfazer, então é "incerto", e nunca "nada foi feito".
      const late = guardOf(outside);
      late.wentOut('prova');
      expect(late.left, outside).toBe(true);
    }
  });
});

describe('F7-FIX-K4G (R-F7-87): toda gravação de uma ação passa pela conferência de quem é a dona', () => {
  it('vigia: o commit guardado tem um lugar só, e a conferência vem logo antes dele', () => {
    const pool = textOf('database/pool/context-pool.ts');
    const order = ['await guard.settle(send, writes, locked);', 'await guard.fence(send, operation, writes);', 'guard.commit(writes)'].map((step) => { expect(pool.split(step), step).toHaveLength(2); return pool.indexOf(step); });
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(pool.slice(order[1]!, order[2]!).split('\n').length).toBeLessThanOrEqual(3);
    expect(files.filter((file) => /\bguard\.commit\(/u.test(textOf(file)))).toEqual(['database/pool/context-pool.ts']);
  });

  it('vigia: nenhuma ação chega ao banco por outro caminho', () => {
    // Só estes abrem conexão: as migrações, o banco da aplicação (com a conferência) e a fila de envio, que roda fora da ação.
    expect(files.filter((file) => /\bnew (?:pg\.)?(?:Pool|Client|ContextPool)\(/u.test(textOf(file))).sort()).toEqual(['database/migration/migration.engine.ts', 'database/pool/pool.manager.ts', 'scheduler/omnichannel-outbox.runtime.ts']);
    expect(textOf('database/pool/pool.manager.ts')).toContain('new ContextPool(');
  });

  it('vigia: quem roda uma ação confirmada, no toque ou na conexão, leva a conferência', () => {
    const marks = files.flatMap((file) => [...textOf(file).matchAll(/\bmark\(\{[^}]*operationId[^}]*\}(, guard)?\)/gu)].map(([, guard]) => [file, guard]));
    expect(marks).toEqual([['function-catalog/confirm.service.ts', ', guard'], ['function-catalog/dispatch-context.ts', ', guard']]);
    const confirm = textOf('function-catalog/confirm.service.ts');
    const dispatches = [...confirm.matchAll(/dispatcher\.dispatch\(\{([^}]*)\}/gu)].map(([, fields]) => fields);
    expect(dispatches.length).toBeGreaterThan(0);
    for (const fields of dispatches) expect(fields).toMatch(/\bguard\b/u);
  });
});
