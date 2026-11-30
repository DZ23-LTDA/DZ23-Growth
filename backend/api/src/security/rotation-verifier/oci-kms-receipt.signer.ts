import { InstancePrincipalsAuthenticationDetailsProviderBuilder } from 'oci-common';
import { KmsCryptoClient, models } from 'oci-keymanagement';

export interface OciKmsReceiptSignerConfig {
  cryptoEndpoint: string;
  keyId: string;
  keyVersionId: string;
}

export interface OciKmsReceiptSignature {
  signature: string;
  signatureAlgorithm: 'ECDSA_SHA_256';
  signingKeyId: string;
}

type SigningClient = {
  sign(request: {
    signDataDetails: {
      message: string;
      keyId: string;
      keyVersionId: string;
      messageType: models.SignDataDetails.MessageType;
      signingAlgorithm: models.SignDataDetails.SigningAlgorithm;
      loggingContext: Record<string, string>;
    };
    opcRequestId: string;
  }): Promise<{ signedData: { keyId: string; keyVersionId: string; signature: string; signingAlgorithm: string } }>;
  close(): void;
};

type ClientFactory = (endpoint: string) => Promise<SigningClient>;

export class OciKmsReceiptSigner {
  private readonly endpoint: string;

  constructor(private readonly config: OciKmsReceiptSignerConfig, private readonly clientFactory: ClientFactory = createInstancePrincipalClient) {
    const endpoint = new URL(config.cryptoEndpoint);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || !endpoint.hostname.endsWith('.oraclecloud.com')) throw new Error('ROTATION_VERIFIER_OCI_KMS_ENDPOINT_INVALID');
    if (!config.keyId.startsWith('ocid1.key.') || !config.keyVersionId.startsWith('ocid1.keyversion.')) {
      throw new Error('ROTATION_VERIFIER_OCI_KMS_KEY_INVALID');
    }
    this.endpoint = endpoint.origin;
  }

  get signingKeyId(): string { return this.config.keyVersionId; }

  async sign(canonicalReceipt: string, runId: string): Promise<OciKmsReceiptSignature> {
    if (!/^[0-9a-f-]{36}$/u.test(runId) || Buffer.byteLength(canonicalReceipt, 'utf8') > 4096) {
      throw new Error('ROTATION_VERIFIER_OCI_KMS_SIGN_INPUT_INVALID');
    }
    const client = await this.clientFactory(this.endpoint);
    try {
      const response = await client.sign({
        signDataDetails: {
          message: Buffer.from(canonicalReceipt, 'utf8').toString('base64'),
          keyId: this.config.keyId,
          keyVersionId: this.config.keyVersionId,
          messageType: models.SignDataDetails.MessageType.Raw,
          signingAlgorithm: models.SignDataDetails.SigningAlgorithm.EcdsaSha256,
          loggingContext: { runId },
        },
        opcRequestId: runId,
      });
      const signed = response.signedData;
      if (signed.keyId !== this.config.keyId || signed.keyVersionId !== this.config.keyVersionId
        || signed.signingAlgorithm !== models.SignDataDetails.SigningAlgorithm.EcdsaSha256
        || !signed.signature || Buffer.from(signed.signature, 'base64').length < 40) {
        throw new Error('ROTATION_VERIFIER_OCI_KMS_RESPONSE_INVALID');
      }
      return { signature: signed.signature, signatureAlgorithm: 'ECDSA_SHA_256', signingKeyId: signed.keyVersionId };
    } finally {
      client.close();
    }
  }
}

async function createInstancePrincipalClient(endpoint: string): Promise<SigningClient> {
  const authenticationDetailsProvider = await new InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
  const client = new KmsCryptoClient({ authenticationDetailsProvider });
  client.endpoint = endpoint;
  return client;
}
