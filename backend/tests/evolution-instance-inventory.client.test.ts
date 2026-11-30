import { describe, expect, it, vi } from 'vitest';

import { EvolutionInstanceClient } from '../api/src/whatsapp/evolution-instance.client.js';

describe('EvolutionInstanceClient inventory', () => {
  it('reads and normalizes provider instances without exposing request credentials', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify([
      { name: 'claimed-instance', connectionStatus: 'open', ownerJid: '595975805599@s.whatsapp.net' },
      { instance: { instanceName: 'unclaimed-instance', state: 'connecting' } },
      { name: 'closed-instance', connectionStatus: 'unexpected-provider-state' },
    ]), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = new EvolutionInstanceClient({
      baseUrl: 'https://evolution.example.test',
      apiKey: 'test-secret-never-returned',
      fetch: fetchMock,
    });

    const inventory = await client.listInstances();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://evolution.example.test/instance/fetchInstances',
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ apikey: 'test-secret-never-returned' }) }),
    );
    expect(inventory).toEqual([
      { instanceName: 'claimed-instance', state: 'open', ownerPhoneNumber: '+595975805599' },
      { instanceName: 'unclaimed-instance', state: 'connecting' },
      { instanceName: 'closed-instance', state: 'unknown' },
    ]);
    expect(JSON.stringify(inventory)).not.toContain('test-secret-never-returned');
  });
});
