/**
 * O aviso do pagamento integrado para a loja, antes de emitir: na configuração da emissão automática e no caixa. A emissão automática não mostra o
 * aviso de cada nota (ninguém vê a prévia), então ele aparece antes. Nunca trava: a falha ao ler vai para o registro e a tela segue sem o aviso.
 */
import { businessDateOf } from '../../../../shared/src/business-date.js';
import { EstablishmentService, postgresEstablishmentBackend } from '../../establishments/index.js';
import { FiscalProfileService, postgresFiscalProfileBackend } from '../profile/index.js';
import { storeIntegrationNotice } from './index.js';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export interface StorePaymentNotice {
  uf: string;
  /** Dia na loja (AAAA-MM-DD): o caixa mostra o aviso uma vez por dia. */
  day: string;
  message: string;
  source: { label: string; url: string };
}

/** Avisos da empresa (um por estado) ou só os do estabelecimento pedido. */
export type StoreNoticeReader = (scope: FiscalScope, establishmentId?: string) => Promise<StorePaymentNotice[]>;

export interface StoreNoticeSource {
  establishments(scope: FiscalScope): Promise<ReadonlyArray<{ id: string; uf: string | null; timeZone: string; active: boolean }>>;
  /** Regime da empresa no perfil fiscal do dia; `null` = ainda sem perfil. */
  crtOn(scope: FiscalScope, establishmentId: string, day: string): Promise<string | null>;
}

type Clock = { now: () => Date };
type Logger = { error(payload: Record<string, unknown>, message: string): void };

export function storeNoticeReader({ source, clock, logger }: { source: StoreNoticeSource; clock: Clock; logger?: Logger }): StoreNoticeReader {
  return async (scope, establishmentId) => {
    try {
      const notices = new Map<string, StorePaymentNotice>();
      for (const { id, uf, timeZone, active } of await source.establishments(scope)) {
        if (!active || uf === null || notices.has(uf) || (establishmentId !== undefined && id !== establishmentId.toLowerCase())) continue;
        const day = businessDateOf(clock.now(), timeZone);
        // Estado sem regra não lê o perfil.
        const notice = storeIntegrationNotice({ uf, crt: null, day }) && storeIntegrationNotice({ uf, crt: await source.crtOn(scope, id, day), day });
        if (notice) notices.set(uf, { uf, day, ...notice });
      }
      return [...notices.values()];
    } catch (error) {
      logger?.error({ event: 'fiscal.payment_notice_unavailable', code: (error as { code?: string } | null)?.code ?? null }, 'Aviso do pagamento integrado indisponível');
      return [];
    }
  };
}

export function postgresStoreNoticeReader(database: DatabaseService, clock: Clock, logger: Logger): StoreNoticeReader {
  const establishments = new EstablishmentService(postgresEstablishmentBackend(database));
  const profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock });
  return storeNoticeReader({ clock, logger, source: {
    establishments: (scope) => establishments.list(scope),
    crtOn: async (scope, establishmentId, day) => (await profiles.findAt(scope, establishmentId, day))?.crt ?? null,
  } });
}
