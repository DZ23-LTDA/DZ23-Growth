import { describe, expect, it } from 'vitest';

import {
  CERTIFICATE_EXPIRY_JOB,
  CERTIFICATE_EXPIRY_THRESHOLDS,
  CertificateError,
  certificateExpiryFiscalJob,
  FiscalCertificateService,
  inMemoryCertificateStore,
  readPfxMetadata,
  scanCertificateExpiry,
} from '../api/src/fiscal/certificates/index.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { SENHA_A1_SINTETICO, gerarA1Sintetico } from './fixtures/certificados/a1-autoassinado-SINTETICO.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJob } from '../api/src/scheduler/finance-worker.runtime.js';
import type {
  CertificateActorContext,
  CertificateProviderGateway,
  InMemoryCertificateStore,
} from '../api/src/fiscal/certificates/index.js';

/*
 * F4-D6 (REQ-F4-034): certificado A1 e CSC da NFC-e só no backend.
 *   - o PFX é lido só em memória (node:crypto/tls); guardam-se só metadados (CNPJ, validade, impressão digital SHA-256,
 *     titular, emissor, cadeia); senha e arquivo nunca persistem;
 *   - CNPJ do certificado × estabelecimento pela RAIZ (regra 213 do MOC 7.0 Anexo I) antes de enviar ao provedor;
 *     vencido, ainda não válido e autoassinado (fora de teste) são recusados antes de enviar;
 *   - o arquivo vai ao emissor (open_notas_br, DEC-69) pela porta; sem emissor conectado, 409 e nada gravado;
 *   - CSC cifrado com a cripto de integration_connections (AES-256-GCM, HKDF) e nunca devolvido;
 *   - alerta de vencimento 30/15/7/1 dias, uma vez cada.
 * Certificados SINTETICOS gerados no teste (autoassinados ou de uma "AC SINTETICO" também gerada aqui).
 */
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 86_400_000;
const A = { tenantId: 'tenant-d6-a', companyId: 'company-d6-a' };
const B = { tenantId: 'tenant-d6-a', companyId: 'company-d6-b' };
const CNPJ_MATRIZ = '12345678000195';
const CNPJ_FILIAL = '12345678000276';
const CNPJ_OUTRA_RAIZ = '98765432000198';
const CSC_SINTETICO = 'CSCSINTETICO0123456789ABCDEF';

const validA1 = (overrides: Partial<Parameters<typeof gerarA1Sintetico>[0]> = {}) => gerarA1Sintetico({
  cnpj: CNPJ_MATRIZ,
  notBefore: new Date(NOW.getTime() - 30 * DAY),
  notAfter: new Date(NOW.getTime() + 300 * DAY),
  ...overrides,
});

type FakeGateway = CertificateProviderGateway & { uploads: number; cscs: Array<{ cscId: string }> };

function fakeGateway(options: { fingerprint?: (sent: string) => string | null; fail?: Error } = {}): FakeGateway {
  const gateway: FakeGateway = {
    providerId: 'open_notas_br',
    uploads: 0,
    cscs: [],
    async uploadCertificate(input) {
      gateway.uploads += 1;
      if (options.fail) throw options.fail;
      // O emissor devolve a impressão digital do que guardou (CertificadoOut.fingerprint_sha256 no open_notas_br).
      return { providerCertificateRef: `onb-${gateway.uploads}`, sha256Fingerprint: options.fingerprint ? options.fingerprint(input.sha256Fingerprint) : input.sha256Fingerprint };
    },
    async setNfceCsc(input) {
      gateway.cscs.push({ cscId: input.cscId });
    },
  };
  return gateway;
}

async function fixture(options: { gateway?: CertificateProviderGateway | null; allowSelfSigned?: boolean; now?: () => Date } = {}) {
  const store: InMemoryCertificateStore = inMemoryCertificateStore();
  const matriz = store.seedEstablishment(A, { cnpj: CNPJ_MATRIZ, uf: 'SP', name: 'Matriz SINTETICO' });
  const filial = store.seedEstablishment(A, { cnpj: CNPJ_FILIAL, uf: 'SP', name: 'Filial SINTETICO' });
  const inativa = store.seedEstablishment(A, { cnpj: '12345678000357', uf: 'SP', name: 'Inativa SINTETICO', active: false });
  const outraEmpresa = store.seedEstablishment(B, { cnpj: CNPJ_OUTRA_RAIZ, uf: 'RJ', name: 'Matriz B SINTETICO' });
  const gateway = options.gateway === undefined ? fakeGateway() : options.gateway;
  const crypto = new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' });
  const service = new FiscalCertificateService({
    store,
    providers: async () => gateway,
    crypto,
    now: options.now ?? (() => NOW),
    allowSelfSigned: options.allowSelfSigned ?? true,
  });
  const events: AuditEvent[] = [];
  const ctx = (scope = A, actorId = 'contador-sintetico'): CertificateActorContext => ({
    scope, actorId, requestId: 'req-d6', audit: async (event) => { events.push(event); },
  });
  return { store, service, gateway, crypto, events, ctx, matriz, filial, inativa, outraEmpresa };
}

const failureOf = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);
const codeOf = async (promise: Promise<unknown>) => {
  const error = await failureOf(promise);
  return error instanceof CertificateError ? error.code : (error as { code?: string } | null)?.code ?? null;
};

describe('F4-D6: leitura do PFX só em memória', () => {
  it('lê CNPJ (otherName 2.16.76.1.3.3 e CN), validade, impressão digital SHA-256 e cadeia', async () => {
    const selfSigned = validA1();
    const meta = await readPfxMetadata(selfSigned.pfx, SENHA_A1_SINTETICO);
    expect(meta).toMatchObject({
      cnpj: CNPJ_MATRIZ,
      sha256Fingerprint: selfSigned.sha256Fingerprint,
      chainStatus: 'autoassinado',
      chainLength: 1,
      notAfter: new Date(NOW.getTime() + 300 * DAY).toISOString(),
      notBefore: new Date(NOW.getTime() - 30 * DAY).toISOString(),
    });
    expect(meta.subject).toContain('EMPRESA SINTETICO LTDA');

    const chained = validA1({ comCadeia: true });
    const withChain = await readPfxMetadata(chained.pfx, SENHA_A1_SINTETICO);
    expect(withChain).toMatchObject({ cnpj: CNPJ_MATRIZ, chainStatus: 'completa', chainLength: 2, sha256Fingerprint: chained.sha256Fingerprint });
    expect(withChain.issuer).toContain('AC SINTETICO RAIZ');
    expect(withChain.rootSubject).toContain('AC SINTETICO RAIZ');

    // CNPJ só no SAN ou só no CN também vale; alfanumérico também.
    expect((await readPfxMetadata(validA1({ cnpjEm: 'so_san' }).pfx, SENHA_A1_SINTETICO)).cnpj).toBe(CNPJ_MATRIZ);
    expect((await readPfxMetadata(validA1({ cnpjEm: 'so_cn' }).pfx, SENHA_A1_SINTETICO)).cnpj).toBe(CNPJ_MATRIZ);
    expect((await readPfxMetadata(validA1({ cnpj: '12ABC34501DE35' }).pfx, SENHA_A1_SINTETICO)).cnpj).toBe('12ABC34501DE35');
  });

  it('senha errada, arquivo que não é PKCS#12, sem CNPJ e CN × SAN divergentes são recusados com código estável', async () => {
    const a1 = validA1();
    expect(await codeOf(readPfxMetadata(a1.pfx, 'senha-errada-SINTETICO'))).toBe('CERTIFICATE_PASSWORD_INVALID');
    expect(await codeOf(readPfxMetadata(Buffer.from('nao sou um pfx SINTETICO'.repeat(10)), SENHA_A1_SINTETICO))).toBe('CERTIFICATE_FILE_INVALID');
    expect(await codeOf(readPfxMetadata(Buffer.concat([Buffer.from([0x30]), Buffer.alloc(900, 7)]), SENHA_A1_SINTETICO))).toBe('CERTIFICATE_FILE_INVALID');
    expect(await codeOf(readPfxMetadata(validA1({ cnpjEm: 'nenhum' }).pfx, SENHA_A1_SINTETICO))).toBe('CERTIFICATE_CNPJ_NOT_FOUND');
    expect(await codeOf(readPfxMetadata(validA1({ cnpjNoSan: CNPJ_OUTRA_RAIZ }).pfx, SENHA_A1_SINTETICO))).toBe('CERTIFICATE_INVALID');
  });

  it('a mensagem de erro nunca traz a senha nem o detalhe cru do OpenSSL', async () => {
    const error = await failureOf(readPfxMetadata(validA1().pfx, 'senha-errada-SINTETICO'));
    expect(error).toBeInstanceOf(CertificateError);
    const text = JSON.stringify({ message: (error as Error).message, details: (error as CertificateError).details ?? null, cause: (error as Error).cause ?? null });
    expect(text.includes('senha-errada-SINTETICO')).toBe(false);
    expect(text.toLowerCase().includes('mac verify')).toBe(false);
  });
});

describe('F4-D6: envio do certificado', () => {
  it('guarda só metadados e nunca a senha nem o PFX', async () => {
    const { service, store, ctx, matriz, gateway, events } = await fixture();
    const a1 = validA1();
    const result = await service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-upload-0001' });
    expect(result).toMatchObject({
      replayed: false,
      certificate: {
        establishmentId: matriz.id, cnpj: CNPJ_MATRIZ, sha256Fingerprint: a1.sha256Fingerprint, providerId: 'open_notas_br',
        notAfter: new Date(NOW.getTime() + 300 * DAY).toISOString(), uploadedBy: 'contador-sintetico', uploadedAt: NOW.toISOString(),
        chainStatus: 'autoassinado',
      },
    });
    expect(gateway && (gateway as FakeGateway).uploads).toBe(1);

    // Varredura de tudo o que ficou guardado: nem senha, nem o arquivo (base64, hex ou binário).
    const dump = store.dump();
    for (const secret of [a1.password, a1.pfx.toString('base64'), a1.pfx.toString('hex'), a1.pfx.subarray(0, 64).toString('base64')]) {
      expect(dump.includes(secret)).toBe(false);
    }
    expect(Object.keys(store.memory.certificates[0]!).sort()).toEqual([
      'chainLength', 'chainStatus', 'cnpj', 'companyId', 'createdAt', 'createdBy', 'establishmentId', 'id', 'issuer', 'notAfter', 'notBefore',
      'providerCertificateRef', 'providerId', 'requestSha256', 'rootSubject', 'serialNumber', 'sha256Fingerprint', 'subject', 'tenantId',
    ]);
    // Trilha na mesma transação, só com metadados; chamada ao provedor registrada sem payload.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'fiscal_setup.certificate.upload', resource: 'fiscal_certificates', recordId: result.certificate.id });
    expect(JSON.stringify(events).includes(a1.password)).toBe(false);
    expect(store.memory.providerCalls).toEqual([expect.objectContaining({ operation: 'certificate_upload', outcome: 'success', providerId: 'open_notas_br' })]);
  });

  it('CNPJ do certificado diferente do estabelecimento → 422 CERTIFICATE_CNPJ_MISMATCH', async () => {
    const { service, ctx, matriz, gateway, store } = await fixture();
    const other = validA1({ cnpj: CNPJ_OUTRA_RAIZ });
    const error = await failureOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: other.pfx, password: other.password, idempotencyKey: 'chave-d6-mismatch-01' }));
    expect(error).toBeInstanceOf(CertificateError);
    expect((error as CertificateError).code).toBe('CERTIFICATE_CNPJ_MISMATCH');
    expect((error as CertificateError).statusCode).toBe(422);
    expect((gateway as FakeGateway).uploads).toBe(0);
    expect(store.memory.certificates).toHaveLength(0);
  });

  it('certificado de outra raiz de CNPJ → 422 CERTIFICATE_CNPJ_MISMATCH antes de enviar; mesma raiz (matriz na filial) passa', async () => {
    const { service, ctx, filial, gateway } = await fixture();
    const outraRaiz = validA1({ cnpj: CNPJ_OUTRA_RAIZ, comCadeia: true });
    expect(await codeOf(service.upload(ctx(), { establishmentId: filial.id, pfx: outraRaiz.pfx, password: outraRaiz.password, idempotencyKey: 'chave-d6-raiz-000001' })))
      .toBe('CERTIFICATE_CNPJ_MISMATCH');
    expect((gateway as FakeGateway).uploads).toBe(0);
    // e-CNPJ da matriz assina pela filial (mesma raiz, regra 213 do MOC 7.0 Anexo I).
    const matrizA1 = validA1({ comCadeia: true });
    const ok = await service.upload(ctx(), { establishmentId: filial.id, pfx: matrizA1.pfx, password: matrizA1.password, idempotencyKey: 'chave-d6-raiz-000002' });
    expect(ok.certificate).toMatchObject({ establishmentId: filial.id, cnpj: CNPJ_MATRIZ, chainStatus: 'completa' });
    expect((gateway as FakeGateway).uploads).toBe(1);
  });

  it('certificado vencido → 422 (e ainda não válido também), sem enviar', async () => {
    const { service, ctx, matriz, gateway } = await fixture();
    const expired = validA1({ notBefore: new Date(NOW.getTime() - 400 * DAY), notAfter: new Date(NOW.getTime() - DAY) });
    const error = await failureOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: expired.pfx, password: expired.password, idempotencyKey: 'chave-d6-vencido-01' }));
    expect((error as CertificateError).code).toBe('CERTIFICATE_EXPIRED');
    expect((error as CertificateError).statusCode).toBe(422);
    const future = validA1({ notBefore: new Date(NOW.getTime() + DAY), notAfter: new Date(NOW.getTime() + 300 * DAY) });
    expect(await codeOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: future.pfx, password: future.password, idempotencyKey: 'chave-d6-futuro-001' })))
      .toBe('CERTIFICATE_NOT_YET_VALID');
    expect((gateway as FakeGateway).uploads).toBe(0);
  });

  it('autoassinado é recusado fora de teste/simulação (CERTIFICATE_CHAIN_UNTRUSTED)', async () => {
    const { service, ctx, matriz, gateway } = await fixture({ allowSelfSigned: false });
    const selfSigned = validA1();
    expect(await codeOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: selfSigned.pfx, password: selfSigned.password, idempotencyKey: 'chave-d6-autoass-01' })))
      .toBe('CERTIFICATE_CHAIN_UNTRUSTED');
    expect((gateway as FakeGateway).uploads).toBe(0);
  });

  it('sem emissor conectado → 409 FISCAL_PROVIDER_NOT_CONNECTED e nada guardado', async () => {
    const { service, ctx, matriz, store } = await fixture({ gateway: null });
    const a1 = validA1();
    const error = await failureOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-sememissor' }));
    expect((error as CertificateError).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect((error as CertificateError).statusCode).toBe(409);
    expect(store.memory.certificates).toHaveLength(0);
  });

  it('erro do provedor: nada guardado, chamada registrada como falha (só o código)', async () => {
    const failing = Object.assign(new Error('falha SINTETICO do provedor'), { code: 'FISCAL_PROVIDER_REJECTED', statusCode: 422 });
    const { service, ctx, matriz, store } = await fixture({ gateway: fakeGateway({ fail: failing }) });
    const a1 = validA1();
    expect(await codeOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-provfalha' }))).toBe('FISCAL_PROVIDER_REJECTED');
    expect(store.memory.certificates).toHaveLength(0);
    expect(store.memory.providerCalls).toEqual([expect.objectContaining({ operation: 'certificate_upload', outcome: 'failure', errorCode: 'FISCAL_PROVIDER_REJECTED' })]);
  });

  it('o provedor guardou outro certificado → 502 e nada guardado', async () => {
    const { service, ctx, matriz, store } = await fixture({ gateway: fakeGateway({ fingerprint: () => 'f'.repeat(64) }) });
    const a1 = validA1();
    expect(await codeOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-provoutro' }))).toBe('FISCAL_PROVIDER_CERTIFICATE_MISMATCH');
    expect(store.memory.certificates).toHaveLength(0);
  });

  it('idempotente: mesma chave e mesmo certificado devolve o mesmo sem reenviar; outro certificado → 409', async () => {
    const { service, ctx, matriz, gateway } = await fixture();
    const a1 = validA1();
    const first = await service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-idem-00001' });
    const again = await service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-idem-00001' });
    expect(again).toMatchObject({ replayed: true, certificate: { id: first.certificate.id } });
    expect((gateway as FakeGateway).uploads).toBe(1);
    const other = validA1({ comCadeia: true });
    expect(await codeOf(service.upload(ctx(), { establishmentId: matriz.id, pfx: other.pfx, password: other.password, idempotencyKey: 'chave-d6-idem-00001' })))
      .toBe('FISCAL_IDEMPOTENCY_CONFLICT');
  });

  it('FIX-DS-B (B-05): dois envios simultâneos com a mesma chave chamam o emissor UMA vez; o outro devolve replayed: true', async () => {
    const { service, ctx, matriz, gateway } = await fixture();
    const a1 = validA1();
    const input = { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-corrida-0001' };
    const results = await Promise.all([service.upload(ctx(), input), service.upload(ctx(), input)]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(results[0]!.certificate.id).toBe(results[1]!.certificate.id);
    expect((gateway as FakeGateway).uploads).toBe(1);
  });

  it('FIX-DS-B (B-05): corrida entre dois processos (a gravação bate na chave única 23505) → relê e devolve replayed: true, sem 500', async () => {
    const { store, ctx, matriz, crypto } = await fixture();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let uploads = 0;
    const slow: CertificateProviderGateway = {
      providerId: 'open_notas_br',
      async uploadCertificate(input) {
        uploads += 1;
        await gate;
        return { providerCertificateRef: `onb-${uploads}`, sha256Fingerprint: input.sha256Fingerprint };
      },
      async setNfceCsc() { /* fora deste teste */ },
    };
    // Duas instâncias do serviço sobre o mesmo armazenamento: a trava em memória de uma não enxerga a outra.
    const options = { store, providers: async () => slow, crypto, now: () => NOW, allowSelfSigned: true };
    const one = new FiscalCertificateService(options);
    const two = new FiscalCertificateService(options);
    const a1 = validA1();
    const input = { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-corrida-0002' };
    const pending = [one.upload(ctx(), input), two.upload(ctx(), input)];
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const results = await Promise.all(pending);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(store.memory.certificates.filter((row) => row.id === results[0]!.certificate.id)).toHaveLength(1);
  });

  it('estabelecimento de outra empresa → 404; desativado → 409; o atual é o último enviado; B não lê o da A', async () => {
    const { service, ctx, matriz, inativa, outraEmpresa } = await fixture();
    const a1 = validA1();
    expect(await codeOf(service.upload(ctx(), { establishmentId: outraEmpresa.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-outraemp1' })))
      .toBe('FISCAL_ESTABLISHMENT_NOT_FOUND');
    expect(await codeOf(service.upload(ctx(), { establishmentId: inativa.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-inativa01' })))
      .toBe('FISCAL_ESTABLISHMENT_INACTIVE');

    expect(await service.current(A, matriz.id)).toBeNull();
    await service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-atual-0001' });
    const renewed = validA1({ comCadeia: true, notAfter: new Date(NOW.getTime() + 700 * DAY) });
    const second = await service.upload(ctx(), { establishmentId: matriz.id, pfx: renewed.pfx, password: renewed.password, idempotencyKey: 'chave-d6-atual-0002' });
    expect((await service.current(A, matriz.id))?.id).toBe(second.certificate.id);
    expect(await service.current(B, matriz.id)).toBeNull();
    expect(await codeOf(service.status(B, matriz.id))).toBe('FISCAL_ESTABLISHMENT_NOT_FOUND');
  });
});

describe('F4-D6: CSC da NFC-e', () => {
  it('CSC salvo cifrado e nunca devolvido', async () => {
    const { service, store, ctx, matriz, crypto, gateway, events } = await fixture();
    const result = await service.setNfceCsc(ctx(), { establishmentId: matriz.id, cscId: '000001', csc: CSC_SINTETICO });
    expect(result).toEqual({ configured: true, cscId: '000001', sentToProvider: true });
    expect(JSON.stringify(result).includes(CSC_SINTETICO)).toBe(false);
    expect((gateway as FakeGateway).cscs).toEqual([{ cscId: '000001' }]);

    // Guardado cifrado (envelope AES-256-GCM da cripto de integration_connections), nunca em claro.
    expect(store.dump().includes(CSC_SINTETICO)).toBe(false);
    const row = store.memory.secrets[0]!;
    expect(row.credentialEnvelope).toMatchObject({ version: 1, algorithm: 'AES-256-GCM', keyId: 'integration-v1' });
    expect(crypto.decryptCredentialSet(row.credentialEnvelope, { ...A, providerId: 'fiscal_nfce_csc', connectionId: row.id })).toEqual({ csc: CSC_SINTETICO, cscId: '000001' });
    // A leitura de uso interno (emissão no backend) decifra; a de tela só diz "configurado".
    expect(await service.runtimeNfceCsc(A, matriz.id)).toEqual({ cscId: '000001', csc: CSC_SINTETICO });
    const status = await service.status(A, matriz.id);
    expect(status.nfceCsc).toMatchObject({ configured: true, cscId: '000001' });
    expect(JSON.stringify(status).includes(CSC_SINTETICO)).toBe(false);
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.nfce_csc.set']);
    expect(JSON.stringify(events).includes(CSC_SINTETICO)).toBe(false);

    // Trocar o CSC regrava cifrado (mesma linha); a empresa B não lê.
    await service.setNfceCsc(ctx(), { establishmentId: matriz.id, cscId: '2', csc: `${CSC_SINTETICO}X` });
    expect(store.memory.secrets).toHaveLength(1);
    expect(await service.runtimeNfceCsc(A, matriz.id)).toEqual({ cscId: '000002', csc: `${CSC_SINTETICO}X` });
    expect(await service.runtimeNfceCsc(B, matriz.id)).toBeNull();
  });

  it('CSC fora do formato → 400; sem emissor conectado ainda grava cifrado e diz que não enviou', async () => {
    const { service, ctx, matriz } = await fixture({ gateway: null });
    for (const [cscId, csc] of [['abc', CSC_SINTETICO], ['1234567', CSC_SINTETICO], ['1', 'curto'], ['1', `${CSC_SINTETICO}!@`], ['1', 'A'.repeat(37)]]) {
      expect(await codeOf(service.setNfceCsc(ctx(), { establishmentId: matriz.id, cscId: cscId!, csc: csc! })), `${cscId}`).toBe('NFCE_CSC_INVALID');
    }
    expect(await service.setNfceCsc(ctx(), { establishmentId: matriz.id, cscId: '7', csc: CSC_SINTETICO })).toEqual({ configured: true, cscId: '000007', sentToProvider: false });
  });
});

describe('F4-D6: alerta de vencimento (rotina certificados-vencendo)', () => {
  it('alerta 30/15/7/1 dias, uma vez cada', async () => {
    expect([...CERTIFICATE_EXPIRY_THRESHOLDS]).toEqual([30, 15, 7, 1]);
    let clock = NOW;
    const { service, store, ctx, matriz } = await fixture({ now: () => clock });
    const notAfter = new Date(NOW.getTime() + 40 * DAY);
    const a1 = validA1({ notAfter });
    const uploaded = await service.upload(ctx(), { establishmentId: matriz.id, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-d6-alerta-001' });

    const run = async (daysBefore: number) => {
      clock = new Date(notAfter.getTime() - daysBefore * DAY);
      return scanCertificateExpiry(store, A, clock);
    };
    expect((await run(35)).created).toBe(0);
    expect((await run(30)).created).toBe(1);
    expect((await run(29.5)).created).toBe(0);
    expect((await run(20)).created).toBe(0);
    expect((await run(15)).created).toBe(1);
    expect((await run(15)).created).toBe(0);
    // Rotina parada de 14 a 7 dias: só o alerta mais urgente (7), sem repetir os anteriores.
    expect((await run(6.5)).created).toBe(1);
    expect((await run(1)).created).toBe(1);
    expect((await run(0.2)).created).toBe(0);
    // Vencido: não gera alerta novo (a tela mostra "vencido").
    expect((await run(-2)).created).toBe(0);
    expect(store.memory.alerts.map((alert) => alert.thresholdDays)).toEqual([30, 15, 7, 1]);
    expect(store.memory.alerts.every((alert) => alert.certificateId === uploaded.certificate.id)).toBe(true);

    // O status mostra os alertas do certificado atual (fonte do sino, I7).
    clock = new Date(notAfter.getTime() - 0.5 * DAY);
    const status = await service.status(A, matriz.id);
    expect(status.expiryAlerts.map((alert) => alert.thresholdDays)).toEqual([30, 15, 7, 1]);
    expect(status.daysToExpire).toBe(0);
  });

  it('certificado renovado zera os alertas (contam pelo certificado atual) e a empresa B não vê os da A', async () => {
    let clock = NOW;
    const { service, store, ctx, matriz } = await fixture({ now: () => clock });
    const old = validA1({ notAfter: new Date(NOW.getTime() + 10 * DAY) });
    await service.upload(ctx(), { establishmentId: matriz.id, pfx: old.pfx, password: old.password, idempotencyKey: 'chave-d6-renova-001' });
    expect((await scanCertificateExpiry(store, A, clock)).created).toBe(1);
    const renewed = validA1({ comCadeia: true, notAfter: new Date(NOW.getTime() + 400 * DAY) });
    await service.upload(ctx(), { establishmentId: matriz.id, pfx: renewed.pfx, password: renewed.password, idempotencyKey: 'chave-d6-renova-002' });
    expect((await scanCertificateExpiry(store, A, clock)).created).toBe(0);
    expect((await service.status(A, matriz.id)).expiryAlerts).toEqual([]);
    expect((await scanCertificateExpiry(store, B, clock)).created).toBe(0);
    clock = new Date(NOW.getTime() + 371 * DAY);
    expect((await scanCertificateExpiry(store, A, clock)).created).toBe(1);
  });
});

describe('F4-D6: rotina no contrato do worker', () => {
  it('certificados-vencendo: diária, a partir das 8h locais, no formato das rotinas do worker', () => {
    const job: FinanceJob = certificateExpiryFiscalJob;
    expect(job).toMatchObject({ name: CERTIFICATE_EXPIRY_JOB, oncePerBusinessDay: true, notBeforeHour: 8, everyMs: 86_400_000 });
    expect(CERTIFICATE_EXPIRY_JOB).toBe('certificados-vencendo');
  });
});