import { describe, expect, it } from 'vitest';

import { withoutTrailingSlashes } from '../../../packages/api-client/src/auth/base-url';

describe('api client base URL normalization', () => {
  it('removes any trailing slash run without regular-expression backtracking', () => {
    expect(withoutTrailingSlashes('https://api.dz23.com.br////')).toBe('https://api.dz23.com.br');
    expect(withoutTrailingSlashes('https://api.dz23.com.br/v1')).toBe('https://api.dz23.com.br/v1');
    expect(withoutTrailingSlashes('/')).toBe('');
  });

  it('handles attacker-sized slash suffixes in linear time', () => {
    const prefix = 'https://api.dz23.com.br';
    expect(withoutTrailingSlashes(prefix + '/'.repeat(100_000))).toBe(prefix);
  });
});
