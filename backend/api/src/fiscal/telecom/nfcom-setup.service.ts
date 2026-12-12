/**
 * F4-M5: cadastros da NFCom — perfil por serviço do catálogo (cClass, pré-pago, uMed, FUST/FUNTTEL marcado) e assinante
 * por contrato (grupo assinante). Escrita com a trilha na MESMA transação (`fiscal.telecom.*`); versão conferida.
 * O cClass é conferido na forma aqui (7 dígitos) e na tabela oficial pela data do fato, na emissão.
 */
import { NFCOM_SERVICE_TYPES, NFCOM_SUBSCRIBER_TYPES, NFCOM_UFS, NFCOM_UNITS, TelecomError } from './nfcom.types.js';

import type { NfcomListQuery, TelecomBackend } from './nfcom-profile.repository.js';
import type { NfcomProductProfile, NfcomProductProfileInput, NfcomSubscriber, NfcomSubscriberInput, TelecomActorContext, TelecomScope } from './nfcom.types.js';

export interface NfcomSetupDependencies {
  backend: TelecomBackend<unknown>;
  clock: { now(): Date };
}

const invalid = (field: string, problem: string) => new TelecomError('NFCOM_INVALID', `NFCom: ${field} ${problem} (MOC NFCom 1.00a Anexo I). Nada foi gravado.`, { field });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function checkProfile(input: NfcomProductProfileInput): void {
  if (!UUID.test(input.productId ?? '')) throw invalid('productId', 'deve ser o id (UUID) do serviço do catálogo');
  if (!/^[0-9]{7}$/u.test(input.cClass ?? '')) throw invalid('cClass', 'deve ter 7 dígitos (campo 94)');
  if (!(NFCOM_UNITS as readonly string[]).includes(input.unit)) throw invalid('unit', 'deve ser 1 (minuto), 2 (MB), 3 (GB) ou 4 (unidade) (campo 97)');
  if (typeof input.prepaid !== 'boolean' || typeof input.fustFunttel !== 'boolean') throw invalid('prepaid/fustFunttel', 'devem ser sim ou não');
}

function checkSubscriber(input: NfcomSubscriberInput): void {
  if (!UUID.test(input.contractId ?? '')) throw invalid('contractId', 'deve ser o id (UUID) do contrato');
  const code = input.subscriberCode ?? '';
  if (code.trim() !== code || code.length < 1 || code.length > 15) throw invalid('subscriberCode', 'deve ter de 1 a 15 caracteres, sem espaço nas pontas (campo 62)');
  if (!(NFCOM_SUBSCRIBER_TYPES as readonly string[]).includes(input.subscriberType)) throw invalid('subscriberType', 'fora da tabela do campo 63');
  if (!(NFCOM_SERVICE_TYPES as readonly string[]).includes(input.serviceType)) throw invalid('serviceType', 'fora da tabela do campo 64');
  if (!/^[0-9]{7}$/u.test(input.serviceAddressCityIbge ?? '')) throw invalid('serviceAddressCityIbge', 'deve ser o código IBGE de 7 dígitos');
  const terminal = input.mainTerminal ?? null;
  const uf = input.mainTerminalUf ?? null;
  if ((terminal === null) !== (uf === null)) throw invalid('mainTerminal', 'e a UF de habilitação vêm juntos (campos 69 e 70)');
  if (terminal !== null && (!/^[0-9]{7,12}$/u.test(terminal) || !(NFCOM_UFS as readonly string[]).includes(uf!))) {
    throw invalid('mainTerminal', 'deve ter de 7 a 12 dígitos com a UF de habilitação');
  }
}

export class NfcomSetupService {
  constructor(private readonly deps: NfcomSetupDependencies) {}

  async upsertProfile(ctx: TelecomActorContext, input: NfcomProductProfileInput): Promise<{ profile: NfcomProductProfile; created: boolean }> {
    checkProfile(input);
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const repository = this.deps.backend.repository;
      if (!await repository.productExists(tx, scope, input.productId)) throw new TelecomError('NFCOM_PRODUCT_NOT_FOUND');
      const before = (await repository.profilesByProducts(tx, scope, [input.productId]))[0] ?? null;
      const { expectedRowVersion, ...values } = input;
      const saved = await repository.upsertProfile(tx, scope, { ...values, productId: values.productId.toLowerCase() }, expectedRowVersion ?? null, ctx.actorId);
      if (saved.outcome === 'version_conflict') throw new TelecomError('NFCOM_VERSION_CONFLICT', undefined, { currentRowVersion: before?.rowVersion ?? null });
      await ctx.audit({
        action: 'fiscal.telecom.profile_upsert', resource: 'fiscal_nfcom_product_profile', recordId: saved.row.id,
        summary: `Perfil da NFCom do serviço gravado (cClass ${saved.row.cClass}).`,
        ...(before ? { before: { cClass: before.cClass, prepaid: before.prepaid, unit: before.unit, fustFunttel: before.fustFunttel, rowVersion: before.rowVersion } } : {}),
        after: { cClass: saved.row.cClass, prepaid: saved.row.prepaid, unit: saved.row.unit, fustFunttel: saved.row.fustFunttel, rowVersion: saved.row.rowVersion },
      }, tx);
      return { profile: saved.row, created: saved.outcome === 'inserted' };
    });
  }

  listProfiles(scope: TelecomScope, query: NfcomListQuery): Promise<{ items: NfcomProductProfile[]; total: number }> {
    return this.deps.backend.transaction(scope, async (tx) => {
      const { rows, total } = await this.deps.backend.repository.listProfiles(tx, scope, query);
      return { items: rows, total };
    });
  }

  async upsertSubscriber(ctx: TelecomActorContext, input: NfcomSubscriberInput): Promise<{ subscriber: NfcomSubscriber; created: boolean }> {
    checkSubscriber(input);
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const repository = this.deps.backend.repository;
      if (!await repository.contractExists(tx, scope, input.contractId)) throw new TelecomError('NFCOM_CONTRACT_NOT_FOUND');
      const before = await repository.findSubscriberByContract(tx, scope, input.contractId);
      const { expectedRowVersion, ...values } = input;
      const saved = await repository.upsertSubscriber(tx, scope, { ...values, contractId: values.contractId.toLowerCase(), mainTerminal: values.mainTerminal ?? null,
        mainTerminalUf: values.mainTerminalUf ?? null }, expectedRowVersion ?? null, ctx.actorId);
      if (saved.outcome === 'version_conflict') throw new TelecomError('NFCOM_VERSION_CONFLICT', undefined, { currentRowVersion: before?.rowVersion ?? null });
      // O código do assinante e o terminal identificam a pessoa: a trilha guarda só tipo, serviço e município.
      await ctx.audit({
        action: 'fiscal.telecom.subscriber_upsert', resource: 'fiscal_nfcom_subscriber', recordId: saved.row.id,
        summary: 'Assinante da NFCom do contrato gravado.',
        ...(before ? { before: { subscriberType: before.subscriberType, serviceType: before.serviceType, city: before.serviceAddressCityIbge, rowVersion: before.rowVersion } } : {}),
        after: { subscriberType: saved.row.subscriberType, serviceType: saved.row.serviceType, city: saved.row.serviceAddressCityIbge, rowVersion: saved.row.rowVersion },
      }, tx);
      return { subscriber: saved.row, created: saved.outcome === 'inserted' };
    });
  }

  listSubscribers(scope: TelecomScope, query: NfcomListQuery): Promise<{ items: NfcomSubscriber[]; total: number }> {
    return this.deps.backend.transaction(scope, async (tx) => {
      const { rows, total } = await this.deps.backend.repository.listSubscribers(tx, scope, query);
      return { items: rows, total };
    });
  }
}
