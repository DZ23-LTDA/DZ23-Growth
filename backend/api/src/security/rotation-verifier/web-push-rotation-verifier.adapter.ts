import { createECDH, timingSafeEqual } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

const base64UrlPattern = /^[A-Za-z0-9_-]+$/u;

export class WebPushRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'web-push-runtime';
  readonly scope = 'web-push' as const;
  readonly componentKeys = ['VAPID_PRIVATE_KEY'] as const;
  readonly providerAccountHash: string;

  private readonly privateKey: Buffer;
  private readonly expectedPublicKey: Buffer;

  constructor(publicKey: string, privateKey: string) {
    super();
    this.expectedPublicKey = decodeCanonicalBase64Url(publicKey, 65, 'WEB_PUSH_PUBLIC_KEY_INVALID');
    this.privateKey = decodeCanonicalBase64Url(privateKey, 32, 'WEB_PUSH_PRIVATE_KEY_INVALID');
    if (this.expectedPublicKey[0] !== 0x04) throw new Error('WEB_PUSH_PUBLIC_KEY_INVALID');
    this.providerAccountHash = hashRotationVerifierAccount(publicKey);
  }

  protected async probe(): Promise<string> {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(this.privateKey);
    const derivedPublicKey = ecdh.getPublicKey(undefined, 'uncompressed');
    if (derivedPublicKey.length !== this.expectedPublicKey.length
      || !timingSafeEqual(derivedPublicKey, this.expectedPublicKey)) {
      throw new Error('WEB_PUSH_KEYPAIR_MISMATCH');
    }
    return 'WEB_PUSH_KEYPAIR_VERIFIED';
  }
}

function decodeCanonicalBase64Url(value: string, expectedLength: number, errorCode: string): Buffer {
  if (!base64UrlPattern.test(value)) throw new Error(errorCode);
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== expectedLength || decoded.toString('base64url') !== value) throw new Error(errorCode);
  return decoded;
}
