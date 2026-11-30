import { describe, expect, it } from 'vitest';

import { hashAuthAttemptValue, sessionMetadataFromRequest } from '../api/src/auth/index.js';

describe('sessionMetadataFromRequest', () => {
  it('stores only hashes and a coarse desktop label', () => {
    const ip = '203.0.113.42';
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';

    const metadata = sessionMetadataFromRequest({ ip, userAgent });

    expect(metadata).toEqual({
      deviceName: 'Computador · Chrome · Windows',
      ipHash: hashAuthAttemptValue(ip),
      userAgentHash: hashAuthAttemptValue(userAgent),
    });
    expect(JSON.stringify(metadata)).not.toContain(ip);
    expect(JSON.stringify(metadata)).not.toContain(userAgent);
  });

  it.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Version/17.5 Mobile/15E148 Safari/604.1', 'Celular · Safari · iOS'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36', 'Celular · Chrome · Android'],
    ['Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) Version/17.5 Mobile/15E148 Safari/604.1', 'Tablet · Safari · iOS'],
  ])('creates a useful safe label for %s', (userAgent, expectedLabel) => {
    expect(sessionMetadataFromRequest({ userAgent })).toMatchObject({ deviceName: expectedLabel });
  });

  it('does not create identifying metadata when request values are absent', () => {
    expect(sessionMetadataFromRequest({})).toEqual({});
  });
});
