import { describe, expect, it } from 'vitest';

import { readOmnichannelWorkerSettings } from '../api/src/scheduler/omnichannel-outbox.runtime.js';

// F0-B7 (auditoria Codex da D8): o health do worker do omnichannel escuta só na interface
// interna do contêiner (o healthcheck roda lá dentro); expor em todas as interfaces é opt-in.
describe('interface do health do worker do omnichannel (F0-B7)', () => {
  it('padrão é 127.0.0.1', () => {
    expect(readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23' }).healthHost).toBe('127.0.0.1');
  });

  it('OMNICHANNEL_WORKER_HEALTH_HOST explícito é respeitado', () => {
    expect(readOmnichannelWorkerSettings({
      DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23',
      OMNICHANNEL_WORKER_HEALTH_HOST: '10.0.0.7',
    }).healthHost).toBe('10.0.0.7');
  });
});
