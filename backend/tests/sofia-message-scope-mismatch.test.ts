import { describe, expect, it } from 'vitest';

import { SofiaMessageScopeMismatchError } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.database-client.js';
import { normalizeError } from '../api/src/core/errors.js';

// F0-B7 (auditoria DeepSeek da C4b): id de mensagem da Sofia já usado em outro inquilino/empresa
// responde 409 com código próprio (não 500 genérico), sem citar conteúdo nem escopo alheio.
describe('colisão de id de mensagem da Sofia entre escopos (F0-B7)', () => {
  it('vira 409 SOFIA_MESSAGE_SCOPE_MISMATCH com mensagem neutra', () => {
    const normalized = normalizeError(new SofiaMessageScopeMismatchError());
    expect(normalized).toMatchObject({ statusCode: 409, code: 'SOFIA_MESSAGE_SCOPE_MISMATCH', details: {} });
    expect(normalized.message).not.toMatch(/tenant|company|inquilino|empresa/iu);
  });
});
