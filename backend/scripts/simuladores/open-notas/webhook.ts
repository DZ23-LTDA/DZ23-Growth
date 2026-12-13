/**
 * F4-D3b: aviso (webhook) do simulador v2 no formato da ONB-060: `X-Notasbr-Signature: t=<epoch>,v1=<hmac>` com
 * HMAC-SHA256 de "{t}.{corpo}", `X-Notasbr-Event`, `X-Notasbr-Delivery` (uuid por entrega). Corpo mínimo e sem dado
 * sensível: `{ modelo, referencia, estado, sequencia_aviso, ocorrido_em }`. O simulador guarda cada aviso em `notices`
 * e, se houver URL de entrega, manda só para loopback (nunca para fora da máquina).
 */
import { createHmac, randomUUID } from 'node:crypto';

export interface AvisoSimulado {
  url: string | null;
  body: string;
  headers: Record<string, string>;
  entregue: boolean | null;
}

export function assinarAviso(segredo: string, corpo: string, t: number): string {
  return `t=${t},v1=${createHmac('sha256', segredo).update(`${t}.${corpo}`).digest('hex')}`;
}

export function montarAviso(segredo: string, evento: string, corpo: Record<string, unknown>, agoraMs: number): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(corpo);
  const t = Math.floor(agoraMs / 1000);
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-notasbr-signature': assinarAviso(segredo, body, t),
      'x-notasbr-event': evento,
      'x-notasbr-delivery': randomUUID(),
    },
  };
}

function loopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/gu, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/** Entrega (best effort, sem esperar): só loopback. */
export function entregarAviso(aviso: AvisoSimulado): void {
  if (!aviso.url || !loopback(aviso.url)) return;
  void fetch(aviso.url, { method: 'POST', headers: aviso.headers, body: aviso.body, redirect: 'error', signal: AbortSignal.timeout(5_000) })
    .then((response) => {
      aviso.entregue = response.ok;
    })
    .catch(() => {
      aviso.entregue = false;
    });
}
