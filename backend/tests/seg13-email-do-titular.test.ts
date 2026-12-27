import { describe, expect, it } from 'vitest';

import { readEmails } from '../shared/src/email-addresses.js';
import { EMAIL_CASES } from './helpers/casos-de-email.js';

/* A leitura única do e-mail (a mesma tabela roda no banco em seg13-email-do-titular.integration.test.ts). */
describe('e-mail: uma leitura só', () => {
  it.each(EMAIL_CASES)('%j', (text, keys) => { expect(readEmails(text)).toEqual(keys); });
  it('o que não é texto não tem e-mail', () => { expect([null, undefined, 1, {}].flatMap(readEmails)).toEqual([]); });
});
