import { createHmac } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

/**
 * De onde veio o aceite dos termos na contratação: endereço e navegador, com o mínimo de dado (LGPD). O endereço vira HMAC com a chave do
 * servidor (confirma um endereço informado, não revela nenhum) e o navegador vira família, versão principal e sistema. Nada disso segue
 * para a Stripe. Guarda: classe 22 `aceite_termos` da matriz; contratação não concluída, 90 dias.
 */
export interface ConsentOrigin {
  checkoutSessionId: string;
  termsVersion: string;
  privacyVersion: string;
  acceptedAt: string;
  receivedAt: string;
  ipHmac: string | null;
  browser: string;
}

export interface ConsentOriginRepository {
  save(origin: ConsentOrigin): Promise<void>;
}

export type ConsentEvidence = Omit<ConsentOrigin, 'ipHmac' | 'browser'> & { ip: string | undefined; userAgent: string | undefined };

export class ConsentOriginRecorder {
  constructor(private readonly repository: ConsentOriginRepository, private readonly key: string) {
    if (key.length < 32) throw new Error('CONSENT_ORIGIN_KEY_TOO_SHORT');
  }

  /** Falhou: quem chama não entrega o endereço de pagamento (contratação sem prova do aceite não segue). */
  async record({ ip, userAgent, ...evidence }: ConsentEvidence): Promise<void> {
    await this.repository.save({ ...evidence, ipHmac: this.hashAddress(ip), browser: browserSummary(userAgent) });
  }

  hashAddress(ip: string | undefined): string | null {
    const address = ip?.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/u, '');
    return address ? createHmac('sha256', this.key).update(`dz23:aceite:v1\0${address}`).digest('hex') : null;
  }
}

const BROWSERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Edge', /\bEdg(?:e|A|iOS)?\/(\d{1,4})/u], ['Opera', /\b(?:OPR|Opera)\/(\d{1,4})/u], ['Samsung Internet', /\bSamsungBrowser\/(\d{1,4})/u],
  ['Firefox', /\b(?:Firefox|FxiOS)\/(\d{1,4})/u], ['Chrome', /\b(?:Chrome|CriOS)\/(\d{1,4})/u], ['Safari', /\bVersion\/(\d{1,4})[\d.]*.*\bSafari\//u],
];
const SYSTEMS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Android', /\bAndroid\b/u], ['iOS', /\b(?:iPhone|iPad|iPod)\b/u], ['Windows', /\bWindows\b/u], ['macOS', /\bMac OS X\b|\bMacintosh\b/u],
  ['ChromeOS', /\bCrOS\b/u], ['Linux', /\bLinux\b/u],
];

/** "Chrome 131 no Windows". Só palavras desta lista e a versão principal: nada do texto recebido é guardado como veio. */
export function browserSummary(userAgent: string | undefined): string {
  const text = (userAgent ?? '').slice(0, 512);
  const browser = BROWSERS.map(([name, pattern]) => [name, pattern.exec(text)?.[1]] as const).find(([, version]) => version);
  const system = SYSTEMS.find(([, pattern]) => pattern.test(text))?.[0];
  const name = browser ? `${browser[0]} ${browser[1]}` : 'Navegador não identificado';
  return system ? `${name} no ${system}` : name;
}

export class DrizzleConsentOriginRepository implements ConsentOriginRepository {
  constructor(private readonly database: DatabaseService) {}

  async save(origin: ConsentOrigin): Promise<void> {
    await this.database.withRlsContext({ keys: { 'dz23.checkout_session_id': origin.checkoutSessionId } }, async (tx) => {
      await tx.execute(sql`
        INSERT INTO public.billing_consent_origins (checkout_session_id, terms_version, privacy_version, accepted_at, received_at, ip_hmac, browser)
        VALUES (${origin.checkoutSessionId}, ${origin.termsVersion}, ${origin.privacyVersion}, ${origin.acceptedAt}::timestamptz,
          ${origin.receivedAt}::timestamptz, ${origin.ipHmac}, ${origin.browser})
      `);
      // O que venceu sai aqui, em lote pequeno; o prazo é o da matriz de guarda, conferido no banco.
      await tx.execute(sql`SELECT public.billing_consent_origins_purge()`);
    });
  }
}
