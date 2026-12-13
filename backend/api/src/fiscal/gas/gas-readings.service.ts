/**
 * F4-M6: unidade consumidora (instalação + medidor) e leituras do medidor. Escrita com a trilha na MESMA transação
 * (`fiscal.gas.*`).
 * - Unidade: uma por contrato; regras do leiaute conferidas aqui e no banco — medidor exige tpMedidor (G180, rej. 520),
 *   conversor não informa (G181, rej. 521), classe 99 exige a descrição (rej. 522); a versão é conferida.
 * - Leitura: só-inserção; atual ≥ anterior (GAS_READING_BACKWARDS); a anterior é a ATUAL da última leitura registrada
 *   (GAS_READING_PREVIOUS_MISMATCH), com a data dela; uma por unidade e data; chave de envio (mesma chave e mesmo corpo →
 *   a mesma leitura; corpo diferente → 409). Consumo em texto de 4 casas, sem float.
 */
import { createHash, randomUUID } from 'node:crypto';

import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import {
  GAS_CONSUMPTION_CLASSES,
  GAS_EQUIPMENT_TYPES,
  GAS_INSTALLATION_TYPES,
  GAS_METER_TYPES,
  GasError,
  gasConsumptionDec,
  normalizeDec,
} from './nfgas.types.js';

import type { GasBackend, GasListQuery } from './gas-units.repository.js';
import type { GasActorContext, GasConsumerUnit, GasReading, GasReadingInput, GasScope, GasUnitInput } from './nfgas.types.js';

export interface GasServiceDependencies {
  backend: GasBackend<unknown>;
  clock: { now(): Date };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const invalid = (field: string, problem: string) => new GasError('GAS_INVALID', `NFGas: ${field} ${problem} (MOC NFGas 1.00g Anexo I). Nada foi gravado.`, { field });

/** Regras do medidor e da instalação (as mesmas do CHECK do banco). */
export function assertGasUnit(input: Omit<GasUnitInput, 'expectedRowVersion' | 'contractId' | 'productId'>): void {
  if (input.unitCode.trim() !== input.unitCode || input.unitCode.length < 1 || input.unitCode.length > 15) throw invalid('unitCode', 'deve ter de 1 a 15 caracteres (idInstalacao, campo 64)');
  if (!(GAS_INSTALLATION_TYPES as readonly string[]).includes(input.installationType)) throw invalid('installationType', 'fora da tabela do campo 66');
  if (!(GAS_CONSUMPTION_CLASSES as readonly string[]).includes(input.consumptionClass)) throw invalid('consumptionClass', 'fora da tabela do campo 68');
  const description = input.classDescription ?? null;
  if ((input.consumptionClass === '99') !== (description !== null && description.trim() !== '')) {
    throw invalid('classDescription', 'é obrigatória na classe 99 e só nela (rejeição 522)');
  }
  if (description !== null && description.trim().length > 200) throw invalid('classDescription', 'deve ter até 200 caracteres (campo 69)');
  if (!/^[0-9]{7}$/u.test(input.serviceAddressCityIbge ?? '')) throw invalid('serviceAddressCityIbge', 'deve ser o código IBGE de 7 dígitos');
  if (!/^[0-9]{7}$/u.test(input.cClass ?? '')) throw invalid('cClass', 'deve ter 7 dígitos (campo 121)');
  const meter = input.meter;
  if (!meter || !(GAS_EQUIPMENT_TYPES as readonly string[]).includes(meter.equipmentType)) throw invalid('meter.equipmentType', 'deve ser 1 (medidor) ou 2 (conversor), campo 95');
  if (meter.equipmentType === '1' && !(GAS_METER_TYPES as readonly string[]).includes(meter.meterType ?? '')) {
    throw invalid('meter.meterType', 'é obrigatório para equipamento medidor (regra G180, rejeição 520)');
  }
  if (meter.equipmentType === '2' && meter.meterType !== null) throw invalid('meter.meterType', 'não se informa para conversor (regra G181, rejeição 521)');
  if (meter.serial.trim() !== meter.serial || meter.serial.length < 2 || meter.serial.length > 20) throw invalid('meter.serial', 'deve ter de 2 a 20 caracteres (idEqp, campo 90)');
}

export class GasUnitsService {
  constructor(private readonly deps: GasServiceDependencies) {}

  async upsert(ctx: GasActorContext, input: GasUnitInput): Promise<{ unit: GasConsumerUnit; created: boolean }> {
    if (!UUID.test(input.contractId ?? '')) throw invalid('contractId', 'deve ser o id (UUID) do contrato');
    if (!UUID.test(input.productId ?? '')) throw invalid('productId', 'deve ser o id (UUID) do item do catálogo');
    assertGasUnit(input);
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const repository = this.deps.backend.repository;
      if (!await repository.contractExists(tx, scope, input.contractId)) throw new GasError('GAS_CONTRACT_NOT_FOUND');
      const itemType = await repository.productType(tx, scope, input.productId);
      if (itemType === null) throw new GasError('GAS_PRODUCT_NOT_FOUND');
      // FIX-O15 (7): o item da NFGas é mercadoria (det.imposto.orig, MOC NFGas 1.00g): serviço e kit não servem.
      if (itemType !== 'produto') throw new GasError('GAS_PRODUCT_NOT_GOODS', undefined, { productId: input.productId.toLowerCase(), itemType });
      const before = await repository.findUnitByContract(tx, scope, input.contractId);
      const { expectedRowVersion, ...values } = input;
      const saved = await repository.upsertUnit(tx, scope, { ...values, contractId: values.contractId.toLowerCase(), productId: values.productId.toLowerCase(),
        classDescription: values.classDescription ?? null }, expectedRowVersion ?? null, ctx.actorId);
      if (saved.outcome === 'version_conflict') throw new GasError('GAS_VERSION_CONFLICT', undefined, { currentRowVersion: before?.rowVersion ?? null });
      const view = (unit: GasConsumerUnit) => ({ unitCode: unit.unitCode, consumptionClass: unit.consumptionClass, cClass: unit.cClass,
        equipmentType: unit.meter.equipmentType, meterType: unit.meter.meterType, rowVersion: unit.rowVersion });
      await ctx.audit({ action: 'fiscal.gas.unit_upsert', resource: 'fiscal_gas_unit', recordId: saved.row.id, summary: `Unidade consumidora ${saved.row.unitCode} gravada.`,
        ...(before ? { before: view(before) } : {}), after: view(saved.row) }, tx);
      return { unit: saved.row, created: saved.outcome === 'inserted' };
    });
  }

  async get(scope: GasScope, id: string): Promise<GasConsumerUnit> {
    const found = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.findUnit(tx, scope, id));
    if (!found) throw new GasError('GAS_UNIT_NOT_FOUND');
    return found;
  }

  list(scope: GasScope, query: GasListQuery): Promise<{ items: GasConsumerUnit[]; total: number }> {
    return this.deps.backend.transaction(scope, async (tx) => {
      const { rows, total } = await this.deps.backend.repository.listUnits(tx, scope, query);
      return { items: rows, total };
    });
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export class GasReadingsService {
  constructor(private readonly deps: GasServiceDependencies) {}

  /** Registra a leitura (atual ≥ anterior). Mesma chave e mesmo corpo → a mesma leitura (`replayed`). */
  async record(ctx: GasActorContext, input: GasReadingInput): Promise<{ reading: GasReading; replayed: boolean }> {
    if (!UUID.test(input.unitId ?? '')) throw invalid('unitId', 'deve ser o id (UUID) da unidade');
    for (const field of ['previousReadOn', 'readOn', 'nextReadOn'] as const) if (!isCalendarDate(input[field])) throw invalid(field, 'deve ser uma data AAAA-MM-DD');
    if (!(input.previousReadOn < input.readOn) || !(input.nextReadOn > input.readOn)) {
      throw invalid('readOn', 'deve ficar depois da leitura anterior e antes da próxima leitura prevista');
    }
    const key = (input.idempotencyKey ?? '').trim();
    if (key.length < 16 || key.length > 128) throw invalid('idempotencyKey', 'deve ter de 16 a 128 caracteres');
    const previousDec = normalizeDec(input.previousDec, 'leitura anterior');
    const currentDec = normalizeDec(input.currentDec, 'leitura atual');
    const consumptionDec = gasConsumptionDec(previousDec, currentDec);
    const correctionFactorDec = input.correctionFactorDec === null || input.correctionFactorDec === undefined ? null : normalizeDec(input.correctionFactorDec, 'fator de correção');
    if (correctionFactorDec === '0.0000') throw invalid('correctionFactorDec', 'deve ser maior que zero');
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const unitId = input.unitId.toLowerCase();
    const keyHash = sha256(`dz23:gas-reading:${scope.tenantId}:${scope.companyId}:${key}`);
    const requestHash = sha256(JSON.stringify([unitId, input.previousReadOn, previousDec, input.readOn, currentDec, correctionFactorDec, input.nextReadOn]));
    return this.deps.backend.transaction(scope, async (tx) => {
      const repository = this.deps.backend.repository;
      const replay = await repository.findReadingByKey(tx, scope, keyHash);
      if (replay) {
        if (replay.requestHash !== requestHash) throw new GasError('GAS_READING_KEY_REUSED');
        const { keyHash: _key, requestHash: _request, ...reading } = replay;
        return { reading, replayed: true };
      }
      if (!await repository.findUnit(tx, scope, unitId)) throw new GasError('GAS_UNIT_NOT_FOUND');
      const last = (await repository.readingsOf(tx, scope, unitId)).at(-1);
      if (last && (last.currentDec !== previousDec || last.readOn !== input.previousReadOn)) {
        throw new GasError('GAS_READING_PREVIOUS_MISMATCH', undefined, { lastReadOn: last.readOn, lastCurrentDec: last.currentDec });
      }
      const row = { id: randomUUID(), unitId, previousReadOn: input.previousReadOn, previousDec, readOn: input.readOn, currentDec, consumptionDec,
        correctionFactorDec, nextReadOn: input.nextReadOn, createdAt: this.deps.clock.now().toISOString(), keyHash, requestHash };
      const inserted = await repository.insertReading(tx, scope, row, ctx.actorId);
      if (inserted === 'key_conflict') throw new GasError('GAS_READING_KEY_REUSED');
      if (inserted === 'date_conflict') throw new GasError('GAS_READING_DUPLICATE_DATE');
      await ctx.audit({ action: 'fiscal.gas.reading_record', resource: 'fiscal_gas_reading', recordId: row.id,
        summary: `Leitura do medidor registrada (${input.readOn}).`, after: { readOn: input.readOn, consumptionDec, correctionFactorDec } }, tx);
      const { keyHash: _key, requestHash: _request, ...reading } = row;
      return { reading, replayed: false };
    });
  }

  list(scope: GasScope, unitId: string): Promise<{ items: GasReading[] }> {
    return this.deps.backend.transaction(scope, async (tx) => {
      if (!await this.deps.backend.repository.findUnit(tx, scope, unitId)) throw new GasError('GAS_UNIT_NOT_FOUND');
      return { items: await this.deps.backend.repository.readingsOf(tx, scope, unitId) };
    });
  }
}
