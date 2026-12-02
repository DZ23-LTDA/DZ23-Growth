import { describe, expect, it } from 'vitest';

import { isPartyDeleted } from '../api/src/routes/workspace-records/workspace-records.handlers.js';

/*
 * F2-FIX18 (item 7): o gatilho finance_party_alive (migração 20261202003400) recusa título do Financeiro
 * para pessoa excluída com 23503 PARTY_DELETED; a rota de registros traduz para 422 FINANCE_PARTY_DELETED
 * (a recusa do banco chega direto ou embrulhada pelo drizzle em `cause`). Outra FK (23503 com outra
 * mensagem) não vira esse erro.
 */
describe('F2-FIX18: título do Financeiro para pessoa excluída', () => {
  it('reconhece a recusa do gatilho, direta ou embrulhada', () => {
    // F2-FIX19: o código estável é o HINT do gatilho (003500), não o texto da mensagem.
    expect(isPartyDeleted({ code: '23503', message: 'PARTY_DELETED', hint: 'DZ23_FINANCE_PARTY_DELETED' })).toBe(true);
    expect(isPartyDeleted({ message: 'Failed query', cause: { code: '23503', message: 'PARTY_DELETED', hint: 'DZ23_FINANCE_PARTY_DELETED' } })).toBe(true);
  });

  it('não confunde com outra recusa', () => {
    expect(isPartyDeleted({ code: '23503', message: 'insert or update violates foreign key constraint' })).toBe(false);
    expect(isPartyDeleted({ code: '23505', message: 'PARTY_DELETED', hint: 'DZ23_FINANCE_PARTY_DELETED' })).toBe(false);
    expect(isPartyDeleted({ code: '23503', message: 'PARTY_DELETED' })).toBe(false);
    expect(isPartyDeleted(new Error('PARTY_DELETED'))).toBe(false);
    expect(isPartyDeleted(null)).toBe(false);
  });
});
