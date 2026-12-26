import { describe, expect, it } from 'vitest';

import { transactionCommand } from '../api/src/database/pool/transaction-text.js';

/** F7-FIX-K4F: o servidor lê o comando de transação como o Postgres lê; o que ele não reconhece não roda. */
describe('comando de transação dentro de um texto SQL', () => {
  it.each([
    ['BEGIN', { kind: 'begin' }], ['begin isolation level serializable read only', { kind: 'begin' }], ['/* c */ start /* d */ transaction read only', { kind: 'begin' }],
    ['savepoint ÉA', { kind: 'savepoint', name: 'Éa' }], ['rollback to éA', { kind: 'rollback_to', name: 'éa' }],
    ['-- c\rsavepoint a', { kind: 'savepoint', name: 'a' }], ['-- c\r\nrollback to a', { kind: 'rollback_to', name: 'a' }],
    ['commit;', { kind: 'commit' }], ['END', { kind: 'commit' }], ['-- fim\ncommit work', { kind: 'commit' }], ['commit and no chain', { kind: 'commit' }],
    ['rollback', { kind: 'rollback' }], ['/* a /* b */ c */ ROLLBACK TRANSACTION;', { kind: 'rollback' }], ['abort', { kind: 'rollback' }],
    ['savepoint a', { kind: 'savepoint', name: 'a' }], ['/* c */ savepoint A', { kind: 'savepoint', name: 'a' }], ['savepoint "A b;c"', { kind: 'savepoint', name: 'A b;c' }], ['savepoint"x""y"', { kind: 'savepoint', name: 'x"y' }],
    ['savepoint/**/a', { kind: 'savepoint', name: 'a' }], ['release a', { kind: 'release', name: 'a' }], ['release /* c */ savepoint a -- d', { kind: 'release', name: 'a' }],
    ['rollback to a', { kind: 'rollback_to', name: 'a' }], ['rollback work to savepoint "a"', { kind: 'rollback_to', name: 'a' }], ['--x\n rollback/* */transaction to a;', { kind: 'rollback_to', name: 'a' }],
  ] as [string, object][])('%s', (text, command) => { expect(transactionCommand(text)).toEqual(command); });

  it.each([
    // Encerrar e já abrir outra, ou vários comandos juntos: a conta do que mudou se perderia no meio. Recusado de propósito.
    'rollback and chain', 'COMMIT WORK AND CHAIN', 'abort and chain', 'select 1 as a$b$; savepoint a; select 2 as c$b$', 'select 1 as é$b$; savepoint a; select 2 as c$b$', 'select 1 -- x\r; savepoint a', 'select t.a$1$; commit; select t.b$1$',
    'commit and chain', 'prepare transaction \'x\'', 'commit prepared \'x\'', 'rollback prepared \'x\'', 'select 1; commit', 'savepoint a; savepoint b', 'rollback to a; select 1', 'savepoint', 'savepoint 1a', "select 'x'; /* c */ rollback",
  ])('não reconhecido: %s', (text) => { expect(transactionCommand(text)).toEqual({ kind: 'desconhecido' }); });

  it.each([
    'select 1 as a$b$, 2 as c$b$', 'select $é$ ; commit; $é$', "select e'a'\n'\\'; commit; --'", 'select a$commit from t', 'select é$b from t -- ; commit\r',
    'select 1', 'SELECT * FROM t WHERE status = \'commit\'', "select 'a; commit'", "select E'\\'; commit; --'", 'select $$ ; rollback; $$', 'select $x$ ; commit; $$ $x$', 'update t set "release" = 1 -- ; commit', '/* ; commit; */ select 1',
    'insert into t (start, "end") values (1, 2)', 'prepare plano as select 1', 'select "a;commit" from t', "select 'it''s; commit'", 'create function f() returns trigger as $guard$ begin return new; end $guard$ language plpgsql',
  ])('comando comum: %s', (text) => { expect(transactionCommand(text)).toBeUndefined(); });
});
