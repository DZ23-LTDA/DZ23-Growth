import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

/*
 * Autenticador virtual: gera um par P-256 e assina de verdade, no formato que o navegador entrega (WebAuthn nível 2). O
 * servidor confere a assinatura com a biblioteca de produção. As opções de cada resposta servem para montar os ataques.
 */
export type AnswerOptions = {
  origin?: string;
  rpId?: string;
  /** Confirmou a pessoa (biometria ou PIN)? Padrão: sim. */
  userVerified?: boolean;
  /** Contador desta assinatura. Padrão: o próximo. */
  counter?: number;
  challenge?: string;
  /** De quem o aparelho diz que a chave é. Padrão: não diz. */
  userHandle?: string;
};
type Options = { challenge: string };

const FLAG = { userPresent: 0x01, userVerified: 0x04, attested: 0x40 };
const base64url = (value: Buffer) => value.toString('base64url');
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest();

export class VirtualAuthenticator {
  readonly credentialId = randomBytes(32);
  private readonly keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  private counter = 0;

  constructor(private readonly site: { origin: string; rpId: string }) {}

  register(options: Options, answer: AnswerOptions = {}): RegistrationResponseJSON {
    const { x, y } = this.keys.publicKey.export({ format: 'jwk' });
    const coordinate = (value?: string) => bytes(Buffer.from(value!, 'base64url'));
    // Chave pública COSE: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}.
    const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), coordinate(x), Buffer.from([0x22]), coordinate(y)]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([this.authData(answer, FLAG.attested), Buffer.alloc(16), length, this.credentialId, cose]);
    const attestationObject = Buffer.concat([Buffer.from([0xa3]), text('fmt'), text('none'), text('attStmt'), Buffer.from([0xa0]), text('authData'), bytes(authData)]);
    return {
      id: base64url(this.credentialId),
      rawId: base64url(this.credentialId),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: base64url(this.clientData('webauthn.create', options, answer)),
        attestationObject: base64url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
    };
  }

  answer(options: Options, answer: AnswerOptions = {}): AuthenticationResponseJSON {
    const clientData = this.clientData('webauthn.get', options, answer);
    const authData = this.authData(answer);
    const signature = createSign('SHA256').update(Buffer.concat([authData, sha256(clientData)])).sign(this.keys.privateKey);
    return {
      id: base64url(this.credentialId),
      rawId: base64url(this.credentialId),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: base64url(clientData), authenticatorData: base64url(authData), signature: base64url(signature),
        ...(answer.userHandle ? { userHandle: base64url(Buffer.from(answer.userHandle, 'utf8')) } : {}),
      },
    };
  }

  private clientData(type: string, options: Options, answer: AnswerOptions): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge: answer.challenge ?? options.challenge, origin: answer.origin ?? this.site.origin, crossOrigin: false }));
  }

  private authData(answer: AnswerOptions, extraFlags = 0): Buffer {
    const counter = answer.counter ?? (this.counter += 1);
    const head = Buffer.alloc(5);
    head.writeUInt8(FLAG.userPresent | (answer.userVerified === false ? 0 : FLAG.userVerified) | extraFlags);
    head.writeUInt32BE(counter, 1);
    return Buffer.concat([sha256(answer.rpId ?? this.site.rpId), head]);
  }
}

function text(value: string): Buffer {
  return Buffer.concat([Buffer.from([0x60 | value.length]), Buffer.from(value)]);
}

function bytes(value: Buffer): Buffer {
  const head = value.length < 256 ? Buffer.from([0x58, value.length]) : Buffer.from([0x59, value.length >> 8, value.length & 0xff]);
  return Buffer.concat([head, value]);
}
