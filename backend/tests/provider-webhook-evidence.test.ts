import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { InMemoryProviderWebhookEvidenceRecorder } from '../api/src/security/provider-webhook-evidence/index.js';

describe('provider webhook evidence ledger', () => {
  it('deduplicates provider retries without storing a credential or payload', async () => {
    const recorder = new InMemoryProviderWebhookEvidenceRecorder();
    const evidence = {
      scope: 'meta-whatsapp' as const,
      credentialKey: 'WHATSAPP_APP_SECRET',
      credentialSource: 'runtime_env' as const,
      authenticationMethod: 'hmac_sha256' as const,
      payloadHash: 'a'.repeat(64),
      requestIdHash: 'b'.repeat(64),
      verifiedAt: new Date('2026-08-09T18:00:00.000Z'),
    };

    await recorder.record(evidence);
    await recorder.record({ ...evidence, requestIdHash: 'c'.repeat(64) });

    expect(recorder.records).toEqual([evidence]);
    expect(JSON.stringify(recorder.records)).not.toContain('secret-value');
  });

  it('keeps the SQL ledger append-only and separates API writer from verifier reader', async () => {
    // F0-C2: conferido na linha de base única (pg_dump), não mais no texto da migração antiga.
    const baseline = await readFile(resolve(
      import.meta.dirname,
      '../api/src/database/migration/scripts/20261128100000_baseline_dz23_v1.sql',
    ), 'utf8');

    expect(baseline).toContain('provider webhook evidence is append only');
    const grants = baseline.split('\n').filter((line) => /^GRANT .* ON TABLE public\.provider_webhook_evidence TO /u.test(line));
    expect(grants.sort()).toEqual([
      'GRANT INSERT ON TABLE public.provider_webhook_evidence TO dz23_app;',
      'GRANT SELECT ON TABLE public.provider_webhook_evidence TO dz23_rotation_verifier;',
    ]);
  });
});
