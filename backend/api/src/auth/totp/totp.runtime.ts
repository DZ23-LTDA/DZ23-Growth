import { SelectingAccountRecoveryCodesRepository } from './account-recovery-codes.repository.js';
import { SelectingTotpRepository } from './totp.repository.js';
import { TotpService } from './totp.service.js';

import type { DatabaseService } from '../../database/index.js';
import type { FastifyInstance } from 'fastify';

/*
 * F1-E3: um TotpService por app. O login (public-auth.handlers.ts) e as rotas do 2FA
 * (plugins/public-auth-totp.ts) pegam o mesmo serviço daqui, então a exigência do segundo fator
 * no login não depende de o plugin de rotas estar registrado. Testes trocam o serviço (relógio
 * e guarda injetados) com `bindTotpService`.
 */
const services = new WeakMap<FastifyInstance, TotpService>();

export function bindTotpService(app: FastifyInstance, service: TotpService): void {
  services.set(app, service);
}

export function totpServiceFor(app: FastifyInstance): TotpService {
  const existing = services.get(app);
  if (existing) return existing;
  const created = new TotpService({
    repository: new SelectingTotpRepository(app.config, app.database),
    accountCodes: new SelectingAccountRecoveryCodesRepository(app.config, app.database),
    secret: app.config.get('JWT_SECRET'),
    issuer: 'DZ23',
  });
  services.set(app, created);
  return created;
}

/** O mesmo serviço, gravando na transação a que `database` está preso; sem transação, o do app. */
export function totpServiceWithin(app: FastifyInstance, database: DatabaseService | undefined): TotpService {
  const service = totpServiceFor(app);
  return database
    ? service.withRepository(new SelectingTotpRepository(app.config, database), new SelectingAccountRecoveryCodesRepository(app.config, database))
    : service;
}
