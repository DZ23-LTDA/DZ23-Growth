import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import { collectProviderEgressFor } from '../api/src/routes/platform/provider-egress.health.js';

class FakeSocket extends EventEmitter {
  setTimeout(_timeout: number, _callback: () => void) { return this; }
  destroy() { return this; }
}

describe('collectProviderEgressFor', () => {
  it('probes only the selected provider without credentials', async () => {
    const hosts: string[] = [];
    const result = await collectProviderEgressFor('stripe', {
      connector: (options) => {
        hosts.push(String(options.host));
        const socket = new FakeSocket();
        queueMicrotask(() => socket.emit('secureConnect'));
        return socket;
      },
    });

    expect(hosts).toEqual(['api.stripe.com']);
    expect(result.status).toBe('healthy');
    expect(result.probes[0]?.status).toBe('reachable');
  });

  it('reports unavailable when no safe network target exists', async () => {
    const result = await collectProviderEgressFor('self_hosted_provider');
    expect(result.status).toBe('unavailable');
    expect(result.probes).toEqual([]);
  });
});
