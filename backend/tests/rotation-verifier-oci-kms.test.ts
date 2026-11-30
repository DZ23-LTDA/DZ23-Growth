import { describe, expect, it, vi } from 'vitest';

import { OciKmsReceiptSigner } from '../api/src/security/rotation-verifier/oci-kms-receipt.signer.js';

const config = {
  cryptoEndpoint: 'https://example-crypto.kms.sa-saopaulo-1.oraclecloud.com',
  keyId: 'ocid1.key.oc1.sa-saopaulo-1.example',
  keyVersionId: 'ocid1.keyversion.oc1.sa-saopaulo-1.example',
};
const runId = '11111111-1111-4111-8111-111111111111';

describe('OCI KMS rotation receipt signer', () => {
  it('uses an instance-principal client and binds ECDSA signature to an explicit key version', async () => {
    const close = vi.fn();
    const sign = vi.fn().mockResolvedValue({ signedData: {
      keyId: config.keyId, keyVersionId: config.keyVersionId,
      signature: Buffer.alloc(72, 1).toString('base64'), signingAlgorithm: 'ECDSA_SHA_256',
    } });
    const factory = vi.fn().mockResolvedValue({ sign, close });
    const signer = new OciKmsReceiptSigner(config, factory);
    await expect(signer.sign('{"receipt":"canonical"}', runId)).resolves.toMatchObject({
      signingKeyId: config.keyVersionId, signatureAlgorithm: 'ECDSA_SHA_256',
    });
    expect(factory).toHaveBeenCalledWith(config.cryptoEndpoint);
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({
      opcRequestId: runId,
      signDataDetails: expect.objectContaining({ keyId: config.keyId, keyVersionId: config.keyVersionId, signingAlgorithm: 'ECDSA_SHA_256' }),
    }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects unsafe endpoints, ambiguous key versions and mismatched KMS responses', async () => {
    expect(() => new OciKmsReceiptSigner({ ...config, cryptoEndpoint: 'https://oraclecloud.com.attacker.test' })).toThrow('ROTATION_VERIFIER_OCI_KMS_ENDPOINT_INVALID');
    expect(() => new OciKmsReceiptSigner({ ...config, keyVersionId: config.keyId })).toThrow('ROTATION_VERIFIER_OCI_KMS_KEY_INVALID');
    const close = vi.fn();
    const signer = new OciKmsReceiptSigner(config, async () => ({
      close,
      sign: vi.fn().mockResolvedValue({ signedData: { keyId: config.keyId, keyVersionId: 'ocid1.keyversion.wrong', signature: Buffer.alloc(72).toString('base64'), signingAlgorithm: 'ECDSA_SHA_256' } }),
    }));
    await expect(signer.sign('{}', runId)).rejects.toThrow('ROTATION_VERIFIER_OCI_KMS_RESPONSE_INVALID');
    expect(close).toHaveBeenCalledOnce();
  });
});
