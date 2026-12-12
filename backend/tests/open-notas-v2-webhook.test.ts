import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  OPEN_NOTAS_V2_WEBHOOK_TOLERANCE_SECONDS,
  OpenNotasV2Error,
  verifyOpenNotasV2Webhook,
} from '../api/src/fiscal/providers/open-notas/index.js';

/*
 * F4-D3b (ONB-060): aviso do `open_notas_br` assinado com HMAC-SHA256 de "{t}.{corpo}" no cabeçalho
 * `X-Notasbr-Signature: t=<epoch>,v1=<hex>`, janela de 300 s, `X-Notasbr-Delivery` único por entrega e dois segredos
 * válidos na rotação. O corpo NUNCA muda estado: o DZ23 só fica sabendo "reconsulte a referência X".
 * A assinatura é calculada aqui com `node:crypto`, independente do código do adaptador. Dados SINTÉTICOS.
 */
const SECRET = 'whsec-SINTETICO-atual-0123456789abcdef0123456789';
const PREVIOUS = 'whsec-SINTETICO-anterior-fedcba9876543210fedcba98';
const REFERENCE = `D3BWEBHOOK${'0'.repeat(21)}1`;
const NOW = new Date('2026-12-10T15:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);

function signed(body: Record<string, unknown>, options: { secret?: string; t?: number; delivery?: string | null; event?: string } = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  const t = options.t ?? T;
  const hmac = createHmac('sha256', options.secret ?? SECRET).update(`${t}.${raw.toString('utf8')}`).digest('hex');
  const headers: Record<string, string> = {
    'x-notasbr-signature': `t=${t},v1=${hmac}`,
    'x-notasbr-event': options.event ?? 'documento.estado_alterado',
  };
  if (options.delivery !== null) headers['x-notasbr-delivery'] = options.delivery ?? '6b1d3f0e-8c2a-4d7e-9f1b-2a3c4d5e6f70';
  return { raw, headers };
}

const NOTICE = { modelo: 'cte', referencia: REFERENCE, estado: 'autorizado', sequencia_aviso: 3, ocorrido_em: '2026-12-10T11:59:00-03:00' };

function errorOf(fn: () => unknown): ProviderError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('esperava ProviderError');
}

describe('aviso (webhook) v2 do open_notas_br', () => {
  const config = { secrets: [SECRET] };

  it('HMAC certo → só a referência a reconsultar (tipo, id da entrega e sequência); nunca o estado', () => {
    const { raw, headers } = signed(NOTICE);
    const notice = verifyOpenNotasV2Webhook(config, raw, headers, NOW);
    expect(notice).toEqual({ reference: REFERENCE, type: 'cte', noticeId: '6b1d3f0e-8c2a-4d7e-9f1b-2a3c4d5e6f70', sequence: 3, event: 'documento.estado_alterado' });
    expect(JSON.stringify(notice)).not.toContain('autorizado');
  });

  it('janela de 300 s: aviso velho ou do futuro → CREDENTIAL_REJECTED', () => {
    expect(OPEN_NOTAS_V2_WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    const old = signed(NOTICE, { t: T - 301 });
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, old.raw, old.headers, NOW)).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const future = signed(NOTICE, { t: T + 301 });
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, future.raw, future.headers, NOW)).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const edge = signed(NOTICE, { t: T - 300 });
    expect(verifyOpenNotasV2Webhook(config, edge.raw, edge.headers, NOW).reference).toBe(REFERENCE);
  });

  it('segredo errado, corpo alterado ou cabeçalho ausente → CREDENTIAL_REJECTED', () => {
    const wrong = signed(NOTICE, { secret: 'whsec-SINTETICO-outro-segredo-00000000000000' });
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, wrong.raw, wrong.headers, NOW)).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const good = signed(NOTICE);
    const altered = Buffer.from(good.raw.toString('utf8').replace('"autorizado"', '"cancelado"'));
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, altered, good.headers, NOW)).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const { 'x-notasbr-signature': _omit, ...semAssinatura } = good.headers;
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, good.raw, semAssinatura, NOW)).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  });

  it('rotação: o segredo anterior continua válido enquanto estiver na lista', () => {
    const { raw, headers } = signed(NOTICE, { secret: PREVIOUS });
    expect(verifyOpenNotasV2Webhook({ secrets: [SECRET, PREVIOUS] }, raw, headers, NOW).reference).toBe(REFERENCE);
    expect(errorOf(() => verifyOpenNotasV2Webhook({ secrets: [SECRET] }, raw, headers, NOW)).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  });

  it('sem segredo configurado (ou curto demais) → NOT_CONNECTED; nada é alterado', () => {
    const { raw, headers } = signed(NOTICE);
    expect(errorOf(() => verifyOpenNotasV2Webhook(null, raw, headers, NOW)).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(errorOf(() => verifyOpenNotasV2Webhook({ secrets: ['curto'] }, raw, headers, NOW)).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
  });

  it('sem X-Notasbr-Delivery, corpo maior que 256 KB, referência fora do formato → REJECTED', () => {
    const noDelivery = signed(NOTICE, { delivery: null });
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, noDelivery.raw, noDelivery.headers, NOW)).code).toBe('FISCAL_PROVIDER_REJECTED');
    const big = signed({ ...NOTICE, sobra: 'x'.repeat(260 * 1024) });
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, big.raw, big.headers, NOW)).code).toBe('FISCAL_PROVIDER_REJECTED');
    const badRef = signed({ ...NOTICE, referencia: '../../etc' });
    expect(errorOf(() => verifyOpenNotasV2Webhook(config, badRef.raw, badRef.headers, NOW)).code).toBe('FISCAL_PROVIDER_REJECTED');
  });

  it('aviso sem documento (certificado vencendo, serviço degradado) → AVISO_SEM_DOCUMENTO (não há referência a reconsultar)', () => {
    const { raw, headers } = signed({ tipo: 'certificado.vencendo', dias: 7, sequencia_aviso: 1, ocorrido_em: '2026-12-10T11:59:00-03:00' }, { event: 'certificado.vencendo' });
    const error = errorOf(() => verifyOpenNotasV2Webhook(config, raw, headers, NOW));
    expect(error).toBeInstanceOf(OpenNotasV2Error);
    expect((error as OpenNotasV2Error).providerCode).toBe('AVISO_SEM_DOCUMENTO');
  });

  it('modelo desconhecido no aviso → tipo null (a reconsulta decide); NFS-e Nacional pelo nome da rota', () => {
    const unknown = signed({ ...NOTICE, modelo: 'nf3e' });
    expect(verifyOpenNotasV2Webhook(config, unknown.raw, unknown.headers, NOW).type).toBeNull();
    const nfse = signed({ ...NOTICE, modelo: 'nfse-nacional' });
    expect(verifyOpenNotasV2Webhook(config, nfse.raw, nfse.headers, NOW).type).toBe('nfse_nacional');
  });
});
