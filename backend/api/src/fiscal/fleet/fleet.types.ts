/**
 * F4-M3 (adendo DEC-69, REQ-F4-109): frota do MDF-e — veículos (tração e reboque) e condutores, por empresa (RLS).
 * O MDF-e rodoviário leva o veículo de tração, até 3 reboques e de 1 a 10 condutores (PL MDF-e 3.00b,
 * `mdfeModalRodoviario_v3.00.xsd`: `veicTracao` 1-1, `veicReboque` 0-3, `condutor` 1-10 —
 * `evidencias/F04/K2/fontes/mdfe-pl-mdfe-300b-nt012025-1-04`).
 *
 * Regras com fonte (todas citam a regra; a validação está em `validateVehicle`/`validateDriver`):
 *  - placa no formato nacional `[A-Z]{3}[0-9][0-9A-Z][0-9]{2}` (MOC MDF-e 3.00b Anexo I, regra F89, rejeição 646: o DZ23
 *    só emite manifesto entre UFs do Brasil, nunca com carregamento ou descarregamento no exterior);
 *  - RENAVAM de 9 a 11 posições (`RENAVAM` TString 9-11; [decisão DZ23] só dígitos);
 *  - tara e capacidade em kg `0|[1-9][0-9]{0,5}` (até 999.999 kg) e capacidade em m³ `0|[1-9][0-9]{0,2}` (esquema);
 *  - tração exige o tipo de rodado `tpRod` 01–06; reboque exige a capacidade em kg (`veicReboque/capKG` 1-1) e não tem
 *    `tpRod`; carroceria `tpCar` 00–05 nos dois (esquema);
 *  - veículo de terceiro leva o proprietário (`prop`): pessoa do cadastro com CPF ou CNPJ, RNTRC de 8 dígitos (TRNTRC)
 *    e o tipo `tpProp` 0-TAC agregado, 1-TAC independente, 2-outros (esquema); veículo próprio não leva `prop` ("Só
 *    preenchido quando o veículo não pertencer à empresa emitente do MDF-e");
 *  - condutor: nome de 2 a 60 caracteres e CPF com DV válido (esquema `condutor`; Anexo I regra F100, rejeição 645).
 * O CPF do condutor é dado pessoal (LGPD, classe de guarda da H5): nunca vai a log, trilha, evento contábil nem resposta
 * da API — a API mostra só o CPF mascarado (`***.456.789-**`).
 */

export const VEHICLE_KINDS = ['tracao', 'reboque'] as const;
export type VehicleKind = (typeof VEHICLE_KINDS)[number];

/** `tpCar` (esquema): 00 não aplicável, 01 aberta, 02 fechada/baú, 03 graneleira, 04 porta-contêiner, 05 sider. */
export const VEHICLE_BODY_TYPES = ['00', '01', '02', '03', '04', '05'] as const;
export type VehicleBodyType = (typeof VEHICLE_BODY_TYPES)[number];

/** `tpRod` (esquema): 01 truck, 02 toco, 03 cavalo mecânico, 04 VAN, 05 utilitário, 06 outros. */
export const VEHICLE_WHEEL_TYPES = ['01', '02', '03', '04', '05', '06'] as const;
export type VehicleWheelType = (typeof VEHICLE_WHEEL_TYPES)[number];

export const VEHICLE_OWNERSHIPS = ['proprio', 'terceiro'] as const;
export type VehicleOwnership = (typeof VEHICLE_OWNERSHIPS)[number];

/** `prop/tpProp` (esquema): 0 TAC agregado, 1 TAC independente, 2 outros. */
export const VEHICLE_OWNER_TYPES = ['tac_agregado', 'tac_independente', 'outros'] as const;
export type VehicleOwnerType = (typeof VEHICLE_OWNER_TYPES)[number];
export const VEHICLE_OWNER_TYPE_CODE: Readonly<Record<VehicleOwnerType, '0' | '1' | '2'>> = Object.freeze({
  tac_agregado: '0', tac_independente: '1', outros: '2',
});

/** Placa no formato nacional (Anexo I regra F89, rejeição 646). */
export const NATIONAL_PLATE = /^[A-Z]{3}[0-9][0-9A-Z][0-9]{2}$/u;
export const RENAVAM_PATTERN = /^[0-9]{9,11}$/u;
export const RNTRC_PATTERN = /^[0-9]{8}$/u;
export const MAX_KG = 999_999;
export const MAX_M3 = 999;

/** UFs do Brasil (sem EX). */
export const FLEET_UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS',
  'RO', 'RR', 'SC', 'SP', 'SE', 'TO'] as const;

export interface FleetScope {
  tenantId: string;
  companyId: string;
}

export interface Vehicle {
  id: string;
  establishmentId: string;
  kind: VehicleKind;
  plate: string;
  renavam: string | null;
  tareKg: number;
  capacityKg: number | null;
  capacityM3: number | null;
  bodyType: VehicleBodyType;
  wheelType: VehicleWheelType | null;
  ownership: VehicleOwnership;
  /** Proprietário (só veículo de terceiro): pessoa do cadastro (F2). */
  ownerPartyId: string | null;
  /** RNTRC do proprietário (registro público da ANTT; não é credencial do emissor). */
  ownerRntrc: string | null;
  ownerType: VehicleOwnerType | null;
  /** UF de licenciamento. */
  uf: string | null;
  active: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type VehicleInput = Omit<Vehicle, 'id' | 'active' | 'rowVersion' | 'createdAt' | 'updatedAt' | 'renavam' | 'capacityKg' | 'capacityM3'
  | 'wheelType' | 'ownerPartyId' | 'ownerRntrc' | 'ownerType' | 'uf'> & {
  renavam?: string | null;
  capacityKg?: number | null;
  capacityM3?: number | null;
  wheelType?: VehicleWheelType | null;
  ownerPartyId?: string | null;
  ownerRntrc?: string | null;
  ownerType?: VehicleOwnerType | null;
  uf?: string | null;
};

/** O tipo (tração/reboque) e o estabelecimento não mudam; o resto sim (com a versão). */
export type VehiclePatch = Partial<Omit<VehicleInput, 'kind' | 'establishmentId'>> & { active?: boolean };

export interface VehicleRow extends Vehicle, FleetScope {
  createKeyHash: string;
  createRequestHash: string;
  lastUpdateKeyHash: string | null;
  lastUpdateRequestHash: string | null;
}

export interface Driver {
  id: string;
  name: string;
  /** `***.456.789-**`: a API nunca devolve o CPF inteiro. */
  cpfMasked: string;
  active: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface DriverInput {
  name: string;
  /** 11 dígitos (com ou sem pontuação na entrada). */
  cpf: string;
}

/** Nome e ativo mudam; o CPF é a identidade do condutor (CPF errado = condutor novo). */
export interface DriverPatch {
  name?: string;
  active?: boolean;
}

/** Linha gravada (com o CPF: só para o servidor montar o MDF-e). */
export interface DriverRow extends Omit<Driver, 'cpfMasked'>, FleetScope {
  cpf: string;
  createKeyHash: string;
  createRequestHash: string;
  lastUpdateKeyHash: string | null;
  lastUpdateRequestHash: string | null;
}

export interface FleetListQuery {
  establishmentId?: string;
  kind?: VehicleKind;
  active?: boolean;
  limit?: number;
  offset?: number;
}

/** CPF mascarado para tela e resposta: só os 6 dígitos do meio. */
export function maskCpf(cpf: string): string {
  const digits = cpf.replace(/\D/gu, '');
  if (digits.length !== 11) return '***.***.***-**';
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

export function toDriverView(row: DriverRow): Driver {
  return { id: row.id, name: row.name, cpfMasked: maskCpf(row.cpf), active: row.active, rowVersion: row.rowVersion, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export function toVehicleView(row: VehicleRow): Vehicle {
  const { tenantId: _t, companyId: _c, createKeyHash: _k, createRequestHash: _h, lastUpdateKeyHash: _u, lastUpdateRequestHash: _r, ...vehicle } = row;
  return vehicle;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FLEET_VEHICLE_NOT_FOUND: { status: 404, message: 'Veículo não encontrado nesta empresa. Confira a lista de veículos.' },
  FLEET_DRIVER_NOT_FOUND: { status: 404, message: 'Condutor não encontrado nesta empresa. Confira a lista de condutores.' },
  FLEET_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.' },
  FLEET_INVALID: { status: 422, message: 'O cadastro tem dado fora da regra do MDF-e. Corrija o que está indicado e salve de novo.' },
  FLEET_OWNER_NOT_FOUND: { status: 422, message: 'O proprietário do veículo não foi encontrado no cadastro desta empresa (ou não tem CPF/CNPJ). Escolha a pessoa de novo.' },
  FLEET_VEHICLE_DUPLICATED: { status: 409, message: 'Já existe um veículo com esta placa nesta empresa. Abra o cadastro existente.' },
  FLEET_DRIVER_DUPLICATED: { status: 409, message: 'Já existe um condutor com este CPF nesta empresa. Abra o cadastro existente.' },
  FLEET_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e salve de novo (uma chave nova é gerada).' },
  FLEET_CONCURRENT_UPDATE: { status: 409, message: 'O cadastro mudou enquanto você editava. Atualize a tela e faça a alteração de novo.' },
} as const;

export type FleetErrorCode = keyof typeof ERRORS;
export const FLEET_ERROR_CODES = Object.keys(ERRORS) as FleetErrorCode[];

export function fleetErrorStatus(code: FleetErrorCode): number {
  return ERRORS[code].status;
}

export interface FleetProblem {
  field: string;
  problem: string;
  source?: string;
}

export class FleetError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FleetErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FleetError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Validação com fonte
 * ---------------------------------------------------------------------------------------------- */

const SCHEMA = 'PL MDF-e 3.00b (mdfeModalRodoviario_v3.00.xsd)';
const F89 = 'MOC MDF-e 3.00b Anexo I, regra F89 (rejeição 646): placa no formato nacional';
const F100 = 'MOC MDF-e 3.00b Anexo I, regra F100 (rejeição 645): CPF do condutor inválido';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const isInt = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === 'string' && (list as readonly string[]).includes(value);

/** Normaliza a placa (maiúsculas, sem hífen nem espaço). */
export function normalizePlate(plate: string): string {
  return typeof plate === 'string' ? plate.toUpperCase().replace(/[\s-]/gu, '') : plate;
}

export function validateVehicle(input: VehicleInput): FleetProblem[] {
  const out: FleetProblem[] = [];
  if (typeof input.establishmentId !== 'string' || !UUID.test(input.establishmentId)) out.push({ field: 'establishmentId', problem: 'id do estabelecimento' });
  if (!oneOf(VEHICLE_KINDS, input.kind)) out.push({ field: 'kind', problem: 'tracao ou reboque' });
  if (typeof input.plate !== 'string' || !NATIONAL_PLATE.test(normalizePlate(input.plate))) out.push({ field: 'plate', problem: 'placa no formato nacional (AAA9A99 ou AAA9999)', source: F89 });
  if (input.renavam !== undefined && input.renavam !== null && (typeof input.renavam !== 'string' || !RENAVAM_PATTERN.test(input.renavam))) {
    out.push({ field: 'renavam', problem: '9 a 11 dígitos', source: SCHEMA });
  }
  if (!isInt(input.tareKg, MAX_KG)) out.push({ field: 'tareKg', problem: 'tara em kg, inteiro de 0 a 999999', source: SCHEMA });
  if (input.capacityKg !== undefined && input.capacityKg !== null && !isInt(input.capacityKg, MAX_KG)) out.push({ field: 'capacityKg', problem: 'inteiro de 0 a 999999', source: SCHEMA });
  if (input.capacityM3 !== undefined && input.capacityM3 !== null && !isInt(input.capacityM3, MAX_M3)) out.push({ field: 'capacityM3', problem: 'inteiro de 0 a 999', source: SCHEMA });
  if (!oneOf(VEHICLE_BODY_TYPES, input.bodyType)) out.push({ field: 'bodyType', problem: 'tpCar 00 a 05', source: SCHEMA });
  if (input.kind === 'tracao' && !oneOf(VEHICLE_WHEEL_TYPES, input.wheelType)) out.push({ field: 'wheelType', problem: 'tpRod 01 a 06 (obrigatório no veículo de tração)', source: SCHEMA });
  if (input.kind === 'reboque') {
    if (input.wheelType !== undefined && input.wheelType !== null) out.push({ field: 'wheelType', problem: 'o reboque não tem tpRod', source: SCHEMA });
    if (input.capacityKg === undefined || input.capacityKg === null) out.push({ field: 'capacityKg', problem: 'capacidade em kg obrigatória no reboque', source: SCHEMA });
  }
  if (input.uf !== undefined && input.uf !== null && !oneOf(FLEET_UFS, input.uf)) out.push({ field: 'uf', problem: 'UF do Brasil', source: SCHEMA });
  if (!oneOf(VEHICLE_OWNERSHIPS, input.ownership)) out.push({ field: 'ownership', problem: 'proprio ou terceiro' });
  if (input.ownership === 'terceiro') {
    if (typeof input.ownerPartyId !== 'string' || !UUID.test(input.ownerPartyId)) out.push({ field: 'ownerPartyId', problem: 'proprietário obrigatório no veículo de terceiro', source: SCHEMA });
    if (typeof input.ownerRntrc !== 'string' || !RNTRC_PATTERN.test(input.ownerRntrc)) out.push({ field: 'ownerRntrc', problem: 'RNTRC do proprietário com 8 dígitos', source: SCHEMA });
    if (!oneOf(VEHICLE_OWNER_TYPES, input.ownerType)) out.push({ field: 'ownerType', problem: 'tac_agregado, tac_independente ou outros (tpProp)', source: SCHEMA });
  } else if (input.ownership === 'proprio') {
    for (const field of ['ownerPartyId', 'ownerRntrc', 'ownerType'] as const) {
      if (input[field] !== undefined && input[field] !== null) out.push({ field, problem: 'veículo próprio não leva proprietário', source: SCHEMA });
    }
  }
  return out;
}

export function normalizeVehicleInput(input: VehicleInput): Omit<VehicleRow, 'id' | 'tenantId' | 'companyId' | 'active' | 'rowVersion' | 'createdAt' | 'updatedAt'
  | 'createKeyHash' | 'createRequestHash' | 'lastUpdateKeyHash' | 'lastUpdateRequestHash'> {
  const third = input.ownership === 'terceiro';
  return {
    establishmentId: input.establishmentId.toLowerCase(),
    kind: input.kind,
    plate: normalizePlate(input.plate),
    renavam: input.renavam ?? null,
    tareKg: input.tareKg,
    capacityKg: input.capacityKg ?? null,
    capacityM3: input.capacityM3 ?? null,
    bodyType: input.bodyType,
    wheelType: input.kind === 'tracao' ? input.wheelType ?? null : null,
    ownership: input.ownership,
    ownerPartyId: third ? (input.ownerPartyId ?? '').toLowerCase() : null,
    ownerRntrc: third ? input.ownerRntrc ?? null : null,
    ownerType: third ? input.ownerType ?? null : null,
    uf: input.uf ?? null,
  };
}

/** Nome do condutor: 2 a 60 caracteres (esquema `condutor/xNome`). CPF com DV válido (F100). */
export function validateDriver(input: { name?: unknown; cpf?: unknown }, options: { cpfRequired: boolean }, isValidCpf: (cpf: string) => boolean): FleetProblem[] {
  const out: FleetProblem[] = [];
  if (input.name !== undefined || options.cpfRequired) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 2 || name.length > 60) out.push({ field: 'name', problem: '2 a 60 caracteres', source: SCHEMA });
  }
  if (options.cpfRequired) {
    const cpf = typeof input.cpf === 'string' ? input.cpf.replace(/[.\-\s]/gu, '') : '';
    if (!/^[0-9]{11}$/u.test(cpf) || !isValidCpf(cpf)) out.push({ field: 'cpf', problem: 'CPF com 11 dígitos e dígito verificador válido', source: F100 });
  }
  return out;
}
