/**
 * F4-M6 (REQ-F4-113; adendo DEC-69, Parte M): NFGas (modelo 76) — nota de gás canalizado a partir do ciclo de contrato e
 * das leituras do medidor. Tipos, domínios do leiaute, conta decimal das leituras (sem float) e erros do módulo.
 *
 * Fonte dos domínios: MOC NFGas 1.00g Anexo I (`evidencias/F04/K2/fontes/nfgas-moc-nfgas-anexo-i-leiaute-e-regras-de-valida-o-v1-00g`):
 * instalacao (campos 63–73: tpInstalacao D30, tpClasse D31), gMed (88–96: tpEqp, tpMedidor; regras G180/rej. 520 e
 * G181/rej. 521), valores de leitura "13 inteiras e 2 a 4 casas" (campos 92 e 94). Dados em tabelas fiscais próprias
 * (decisão 8 do adendo).
 */

export const GAS_INSTALLATION_TYPES = ['1', '2', '3'] as const;
export type GasInstallationType = (typeof GAS_INSTALLATION_TYPES)[number];
export const GAS_CONSUMPTION_CLASSES = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '99'] as const;
export type GasConsumptionClass = (typeof GAS_CONSUMPTION_CLASSES)[number];
export const GAS_EQUIPMENT_TYPES = ['1', '2'] as const;
export type GasEquipmentType = (typeof GAS_EQUIPMENT_TYPES)[number];
export const GAS_METER_TYPES = ['1', '2', '3', '4'] as const;
export type GasMeterType = (typeof GAS_METER_TYPES)[number];

/** Tipo do item do catálogo (`catalog_items.type`). A unidade consumidora só aceita `produto` (FIX-O15, item 7). */
export type GasCatalogItemType = 'produto' | 'servico' | 'kit';

export interface GasScope {
  tenantId: string;
  companyId: string;
}

export interface GasMeter {
  /** tpEqp: 1 medidor, 2 conversor. */
  equipmentType: GasEquipmentType;
  /** tpMedidor (1 turbina, 2 rotativo, 3 diafragma, 4 ultrassônico): exigido no medidor (520), proibido no conversor (521). */
  meterType: GasMeterType | null;
  /** idEqp (2 a 20). */
  serial: string;
}

export interface GasConsumerUnit {
  id: string;
  contractId: string;
  /** Item do catálogo que fatura o gás do contrato. */
  productId: string;
  /** idInstalacao (1 a 15). */
  unitCode: string;
  installationType: GasInstallationType;
  consumptionClass: GasConsumptionClass;
  /** xClasse: só e sempre na classe 99 (rej. 522). */
  classDescription: string | null;
  /** Município IBGE da instalação: local do consumo (ICMS interno e local do IBS). */
  serviceAddressCityIbge: string;
  /** cClass do item da NFGas (7 dígitos). A tabela de classificação do item da NFGas não está publicada para download (PEND-59). */
  cClass: string;
  meter: GasMeter;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type GasUnitInput = Omit<GasConsumerUnit, 'id' | 'rowVersion' | 'createdAt' | 'updatedAt'> & { expectedRowVersion?: number | undefined };

export interface GasReading {
  id: string;
  unitId: string;
  previousReadOn: string;
  /** Leitura anterior em texto decimal de 4 casas. */
  previousDec: string;
  readOn: string;
  currentDec: string;
  /** atual − anterior, 4 casas. */
  consumptionDec: string;
  /** Fator de correção (PTZ), 4 casas, ou `null`. */
  correctionFactorDec: string | null;
  /** Data prevista da próxima leitura (gFat/dProxLeitura). */
  nextReadOn: string;
  createdAt: string;
}

export interface GasReadingInput {
  unitId: string;
  previousReadOn: string;
  previousDec: string;
  readOn: string;
  currentDec: string;
  correctionFactorDec: string | null;
  nextReadOn: string;
  idempotencyKey: string;
}

/** O que o enriquecedor do ciclo acrescenta em `payload.enrichments.nfgas`. */
export interface NfgasEnrichment {
  unit: Omit<GasConsumerUnit, 'id' | 'rowVersion' | 'createdAt' | 'updatedAt' | 'contractId'>;
  /** A leitura da competência (data da leitura dentro do mês), ou `null`. */
  reading: Omit<GasReading, 'id' | 'createdAt' | 'unitId'> | null;
  contract: { number: string };
  billing: { competence: string; dueDate: string; barcode: string | null };
}

export interface GasActorContext extends GasScope {
  actorId: string;
  audit(event: { action: string; resource: string; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown> }, tx: unknown): Promise<void>;
}

const ERRORS = {
  GAS_INVALID: { status: 422, message: 'Os dados da unidade consumidora ou da leitura estão fora do leiaute da NFGas (MOC NFGas 1.00g Anexo I). Corrija; nada foi gravado.' },
  GAS_READING_BACKWARDS: { status: 422, message: 'A leitura atual é menor que a anterior. Confira o medidor: leitura atual maior ou igual à anterior.' },
  GAS_READING_PREVIOUS_MISMATCH: { status: 422, message: 'A leitura anterior informada não é a leitura atual da última leitura registrada desta unidade. Use a última leitura como anterior.' },
  GAS_READING_KEY_REUSED: { status: 409, message: 'Esta chave de envio já foi usada para outra leitura. Gere uma chave nova.' },
  GAS_READING_DUPLICATE_DATE: { status: 409, message: 'Já há leitura desta unidade nesta data.' },
  GAS_UNIT_NOT_FOUND: { status: 404, message: 'Unidade consumidora não encontrada nesta empresa.' },
  GAS_CONTRACT_NOT_FOUND: { status: 404, message: 'Contrato não encontrado nesta empresa.' },
  GAS_PRODUCT_NOT_FOUND: { status: 404, message: 'Item do catálogo não encontrado nesta empresa.' },
  // FIX-O15 (7): a NFGas exige a origem da mercadoria do item (det.imposto.orig, MOC NFGas 1.00g), que só o produto tem.
  // FIX-O16 (4): o texto diz só o que a gravação confere — o tipo do item no catálogo (produto); NCM e origem não são conferidos aqui.
  GAS_PRODUCT_NOT_GOODS: { status: 422, message: 'O item da unidade consumidora tem de ser um produto (mercadoria) do catálogo; serviço e kit não servem para a NFGas. '
    + 'Escolha o produto do gás.' },
  GAS_VERSION_CONFLICT: { status: 409, message: 'A unidade consumidora mudou desde que você abriu (ou o código já está em uso). Abra de novo e repita a alteração.' },
  NFGAS_UNIT_MISSING: { status: 422, message: 'O contrato não tem a unidade consumidora (instalação e medidor) cadastrada. Cadastre em Configurações fiscais › Gás; nada foi enviado.' },
  NFGAS_READING_MISSING: { status: 422, message: 'Não há leitura do medidor na competência do ciclo. Registre a leitura do mês e emita de novo; nada foi enviado.' },
  NFGAS_ITEM_WITHOUT_UNIT: { status: 422, message: 'A NFGas do ciclo leva um único item: o gás da unidade consumidora. Ajuste os itens do contrato; nada foi enviado.' },
  NFGAS_QUANTITY_MISMATCH: { status: 422, message: 'A quantidade faturada no ciclo é diferente do consumo medido (atual − anterior, corrigido pelo fator). Ajuste a cobrança do ciclo; nada foi enviado.' },
  NFGAS_BILLING_CODE_MISSING: { status: 422, message: 'A fatura da NFGas exige a linha digitável da cobrança (gFat/codBarras, obrigatório no faturamento normal). Gere a cobrança do ciclo; nada foi enviado.' },
} as const;

export type GasErrorCode = keyof typeof ERRORS;
export const GAS_ERROR_CODES = Object.keys(ERRORS) as GasErrorCode[];
export const gasErrorStatus = (code: GasErrorCode): number => ERRORS[code].status;

export class GasError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: GasErrorCode, message?: string, readonly details: Record<string, unknown> = {}) {
    super(message ?? ERRORS[code].message);
    this.name = 'GasError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Conta decimal de 4 casas (inteiros de décimos de milésimo; nunca float)
 * ---------------------------------------------------------------------------------------------- */

const SCALE = 10_000n;
const DEC = /^(\d{1,13})(?:\.(\d{1,4}))?$/u;

/** Texto decimal (até 13 inteiros e 4 casas) → inteiro em décimos de milésimo. */
export function decToUnits(value: string, field = 'valor'): bigint {
  const match = typeof value === 'string' ? DEC.exec(value) : null;
  if (!match) throw new GasError('GAS_INVALID', `${field} deve ter até 13 inteiros e 4 casas decimais, com ponto.`);
  return BigInt(match[1]!) * SCALE + BigInt((match[2] ?? '').padEnd(4, '0'));
}

/** Inteiro em décimos de milésimo → texto com 4 casas. */
export function unitsToDec(units: bigint): string {
  const sign = units < 0n ? '-' : '';
  const abs = units < 0n ? -units : units;
  return `${sign}${abs / SCALE}.${String(abs % SCALE).padStart(4, '0')}`;
}

/** Texto normalizado com 4 casas. */
export const normalizeDec = (value: string, field?: string) => unitsToDec(decToUnits(value, field));

/** Consumo = atual − anterior, texto de 4 casas; atual menor → GAS_READING_BACKWARDS. */
export function gasConsumptionDec(previousDec: string, currentDec: string): string {
  const previous = decToUnits(previousDec, 'leitura anterior');
  const current = decToUnits(currentDec, 'leitura atual');
  if (current < previous) throw new GasError('GAS_READING_BACKWARDS');
  return unitsToDec(current - previous);
}

/** Volume corrigido = consumo × fator (4 casas, NBR 5891: empate vai ao par). Sem fator: o consumo. */
export function correctedVolumeDec(consumptionDec: string, factorDec: string | null): string {
  const consumption = decToUnits(consumptionDec, 'consumo');
  if (factorDec === null) return unitsToDec(consumption);
  const factor = decToUnits(factorDec, 'fator de correção');
  if (factor === 0n) throw new GasError('GAS_INVALID', 'O fator de correção deve ser maior que zero.');
  const product = consumption * factor;
  let quotient = product / SCALE;
  const remainder = product % SCALE;
  if (remainder * 2n > SCALE || (remainder * 2n === SCALE && quotient % 2n === 1n)) quotient += 1n;
  return unitsToDec(quotient);
}

/** Primeiro dia do mês seguinte à competência (AAAA-MM) — limite exclusivo do mês. */
export function nextMonthStart(competence: string): string {
  const [year, month] = competence.split('-').map(Number) as [number, number];
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
}
