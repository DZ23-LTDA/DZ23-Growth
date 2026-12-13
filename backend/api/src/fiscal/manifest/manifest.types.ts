/**
 * F4-M3 (adendo DEC-69, REQ-F4-109): manifesto — a OPERAÇÃO DE ORIGEM do MDF-e (modelo 58), modal rodoviário. O
 * manifesto guarda o percurso (UF de início, UFs de percurso, UF de fim), os municípios de carregamento, os municípios de
 * descarregamento com os documentos vinculados (CT-e e NF-e), o veículo de tração, os reboques, os condutores, a carga,
 * o seguro e os contratantes; quem EMITE é o serviço da D4 (`POST /api/fiscal/v2/documents` com
 * `origin.kind = 'manifesto'` e `type = 'mdfe'`), pelo roteador da D5. O MDF-e NÃO tem tributo (MOC MDF-e 3.00b Anexo I:
 * nenhum grupo de imposto; `tot` só totaliza a carga) nem evento contábil (H3).
 *
 * Fontes (pastas da K2): MOC MDF-e 3.00b Visão Geral (`mdfe-moc-mdfe-visaogeral-v3-00b`), Anexo I — leiaute e regras de
 * validação (`mdfe-moc-mdfe-anexo-i-leiaute-e-regras-valida-o-v3-00b`) e esquemas PL MDF-e 3.00b NT 2025.001 v1.05
 * (`mdfe-pl-mdfe-300b-nt012025-1-04`). Regras usadas (todas citadas no problema devolvido):
 *  - `infMunCarrega` 1–50, município da UF de carregamento (F08, rej. 456), sem repetir (F10, rej. 685);
 *  - `infPercurso` 0–25 UFs ("não é necessário repetir as UF de início e fim"); `infMunDescarga` 1–1000, município da UF
 *    de descarregamento (F11, rej. 612), sem repetir (F13, rej. 680), cada um com ao menos um documento (F26, rej. 616);
 *  - carregamento posterior (`indCarregaPosterior` = 1): só carga própria (F24, rej. 707), mesma UF (F22, rej. 704), um
 *    município de carregamento igual ao único de descarregamento (F21, rej. 703) e nenhum documento (F27, rej. 706; a F26
 *    não se aplica) — as NF-e entram depois pelo evento de inclusão de DF-e (110115);
 *  - prestador de serviço de transporte (tpEmit 1) não informa NF-e (F14, rej. 638); transportador de carga própria
 *    (tpEmit 2) não informa CT-e (F15, rej. 639); chave de CT-e modelo 57 e de NF-e modelo 55 com DV (F05, rej. 253);
 *  - `qCTe`/`qNFe` = documentos relacionados (F51, rej. 667) — conferido na montagem e de novo no adaptador;
 *  - `condutor` 1–10 sem CPF repetido (F99, rej. 577); `veicReboque` 0–3;
 *  - seguro obrigatório para o prestador (F91, rej. 698) com seguradora, CNPJ, apólice e averbação (F92, rej. 699) e o
 *    CNPJ/CPF do responsável quando o contratante responde (F93, rej. 542);
 *  - contratante (`infContratante`) obrigatório para o prestador e para a carga própria com tipo de transportador (F94,
 *    rej. 578: o DZ23 não informa CIOT nem vale-pedágio, então o contratante é exigido);
 *  - `vCarga` 13,2 e `qCarga` 11,4 (leiaute); unidade 01-KG ou 02-TON (`cUnid`);
 *  - produto predominante (`prodPred`): tipo de carga 01–11 (Resolução ANTT 5.849/2019 citada no leiaute) e descrição
 *    1–120; NCM de 8 dígitos quando informado.
 * Regras do DZ23 ([decisão DZ23], sem regra SEFAZ): sem exterior (UF `EX`) nem CT-e globalizado (tpEmit 3) nesta versão;
 * o mesmo documento não aparece em dois municípios de descarregamento.
 */

export const MANIFEST_EMITTER_TYPES = ['prestador_servico', 'carga_propria'] as const;
export type ManifestEmitterType = (typeof MANIFEST_EMITTER_TYPES)[number];
/** `ide/tpEmit` (Anexo I): 1 prestador de serviço de transporte, 2 transportador de carga própria. */
export const MDFE_TP_EMIT: Readonly<Record<ManifestEmitterType, '1' | '2'>> = Object.freeze({ prestador_servico: '1', carga_propria: '2' });

export const MANIFEST_CARRIER_TYPES = ['etc', 'tac', 'ctc'] as const;
export type ManifestCarrierType = (typeof MANIFEST_CARRIER_TYPES)[number];
/** `ide/tpTransp` (Anexo I): 1 ETC, 2 TAC, 3 CTC. */
export const MDFE_TP_TRANSP: Readonly<Record<ManifestCarrierType, '1' | '2' | '3'>> = Object.freeze({ etc: '1', tac: '2', ctc: '3' });

export const MANIFEST_CARGO_UNITS = ['KG', 'TON'] as const;
export type ManifestCargoUnit = (typeof MANIFEST_CARGO_UNITS)[number];
/** `tot/cUnid` (Anexo I): 01 KG, 02 TON. */
export const MDFE_C_UNID: Readonly<Record<ManifestCargoUnit, '01' | '02'>> = Object.freeze({ KG: '01', TON: '02' });

/** `prodPred/tpCarga` (Anexo I, conforme a Resolução ANTT 5.849/2019): 01 granel sólido … 11 perigosa carga geral. */
export const MANIFEST_CARGO_TYPES = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11'] as const;
export type ManifestCargoType = (typeof MANIFEST_CARGO_TYPES)[number];

export const MANIFEST_INSURANCE_RESPONSIBLES = ['emitente', 'contratante'] as const;
export type ManifestInsuranceResponsible = (typeof MANIFEST_INSURANCE_RESPONSIBLES)[number];
/** `seg/infResp/respSeg` (Anexo I): 1 emitente do MDF-e, 2 responsável pela contratação do transporte. */
export const MDFE_RESP_SEG: Readonly<Record<ManifestInsuranceResponsible, '1' | '2'>> = Object.freeze({ emitente: '1', contratante: '2' });

/** Gravados: rascunho e pronto. `emitido` é calculado (há MDF-e vivo do manifesto). */
export const MANIFEST_STATUSES = ['rascunho', 'pronto', 'emitido'] as const;
export type ManifestStatus = (typeof MANIFEST_STATUSES)[number];
export const MANIFEST_STORED_STATUSES = ['rascunho', 'pronto'] as const;

/** UFs do Brasil e o código IBGE de cada uma (mesma tabela do M1/A3). Sem `EX` ([decisão DZ23]). */
export const MANIFEST_UF_IBGE: Readonly<Record<string, string>> = Object.freeze({
  AC: '12', AL: '27', AP: '16', AM: '13', BA: '29', CE: '23', DF: '53', ES: '32', GO: '52', MA: '21', MT: '51', MS: '50', MG: '31',
  PA: '15', PB: '25', PR: '41', PE: '26', PI: '22', RJ: '33', RN: '24', RS: '43', RO: '11', RR: '14', SC: '42', SP: '35', SE: '28', TO: '17',
});

export const MANIFEST_LIMITS = Object.freeze({
  loadingCities: 50,
  routeUfs: 25,
  unloadings: 1000,
  documentsPerCity: 10_000,
  drivers: 10,
  trailers: 3,
  contractors: 20,
  insurances: 20,
  endorsements: 50,
  /** `vCarga` 13,2: até 9.999.999.999.999,99. */
  cargoCents: 999_999_999_999_999,
});

export interface ManifestUnloading {
  cityIbge: string;
  /** Chaves de CT-e (modelo 57) — prestador de serviço. */
  cteKeys: string[];
  /** Chaves de NF-e (modelo 55) — carga própria. */
  nfeKeys: string[];
}

export interface ManifestInsurance {
  responsible: ManifestInsuranceResponsible;
  /** CNPJ (14) ou CPF (11) do contratante responsável pelo seguro (F93). */
  responsibleDocument: string | null;
  /** `infSeg/xSeg` (1–30). */
  insurerName: string | null;
  /** `infSeg/CNPJ`. */
  insurerCnpj: string | null;
  /** `nApol` (1–20). */
  policy: string | null;
  /** `nAver` (1–40 cada). */
  endorsements: string[];
}

export interface ManifestCargo {
  /** `tot/vCarga` em centavos. */
  valueCents: number;
  /** `tot/qCarga` (peso bruto), texto decimal de até 4 casas. */
  quantityDec: string;
  unit: ManifestCargoUnit;
  /** `prodPred/xProd` (1–120). */
  predominantProduct: string | null;
  cargoType: ManifestCargoType | null;
  ncm: string | null;
}

export interface Manifest {
  id: string;
  establishmentId: string;
  emitterType: ManifestEmitterType;
  carrierType: ManifestCarrierType | null;
  /**
   * Carregamento posterior (`ide/indCarregaPosterior` = 1, Anexo I F21–F27): os documentos entram depois, pelo evento de
   * inclusão de DF-e (110115). Só carga própria, mesma UF, um município de carregamento igual ao de descarregamento.
   */
  laterLoading: boolean;
  startUf: string;
  endUf: string;
  /** UFs de percurso, na ordem da viagem (sem a de início e a de fim). */
  route: string[];
  loadingCities: string[];
  unloading: ManifestUnloading[];
  vehicleId: string;
  trailerIds: string[];
  driverIds: string[];
  contractorPartyIds: string[];
  cargo: ManifestCargo;
  insurance: ManifestInsurance[];
  /** Data do fato (AAAA-MM-DD) no fuso do estabelecimento. */
  factDate: string;
  status: ManifestStatus;
  /** Dono da operação ("só os seus"): quem lançou. */
  ownerId: string;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type ManifestInput = Omit<Manifest, 'id' | 'status' | 'ownerId' | 'rowVersion' | 'createdAt' | 'updatedAt' | 'carrierType' | 'route' | 'trailerIds'
  | 'contractorPartyIds' | 'insurance' | 'cargo' | 'laterLoading'> & {
  carrierType?: ManifestCarrierType | null;
  laterLoading?: boolean;
  route?: string[];
  trailerIds?: string[];
  contractorPartyIds?: string[];
  insurance?: Array<Partial<ManifestInsurance> & { responsible: ManifestInsuranceResponsible }>;
  cargo: Omit<ManifestCargo, 'predominantProduct' | 'cargoType' | 'ncm'> & Partial<Pick<ManifestCargo, 'predominantProduct' | 'cargoType' | 'ncm'>>;
};

/** O estabelecimento não muda; o resto sim (sem MDF-e vivo). */
export type ManifestPatch = Partial<Omit<ManifestInput, 'establishmentId'>>;

export interface ManifestListQuery {
  establishmentId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface ManifestScope {
  tenantId: string;
  companyId: string;
}

/** Linha gravada. */
export interface ManifestRow extends Omit<Manifest, 'status'>, ManifestScope {
  status: (typeof MANIFEST_STORED_STATUSES)[number];
  createIdempotencyKeyHash: string;
  createRequestHash: string;
  lastUpdateKeyHash: string | null;
  lastUpdateRequestHash: string | null;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  MDFE_MANIFEST_NOT_FOUND: { status: 404, message: 'Manifesto não encontrado nesta empresa. Confira a lista de manifestos.' },
  MDFE_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.' },
  MDFE_INVALID: { status: 422, message: 'O manifesto tem dado fora da regra do MDF-e. Corrija o que está indicado e salve de novo.' },
  MDFE_DRIVER_REQUIRED: {
    status: 422,
    message: 'O MDF-e rodoviário precisa de pelo menos um condutor (até 10). Escolha o condutor do veículo e salve de novo.',
  },
  FISCAL_ACCESS_KEY_INVALID: {
    status: 422,
    message: 'Chave de acesso inválida: confira as 44 posições, o dígito verificador e o modelo (CT-e 57 ou NF-e 55). Nada foi salvo.',
  },
  MDFE_VEHICLE_NOT_FOUND: { status: 422, message: 'O veículo (ou um reboque) não está ativo na frota desta empresa. Confira o cadastro de veículos.' },
  MDFE_DRIVER_NOT_FOUND: { status: 422, message: 'Um condutor não está ativo no cadastro desta empresa. Confira o cadastro de condutores.' },
  MDFE_PARTY_NOT_FOUND: { status: 422, message: 'Um contratante não foi encontrado no cadastro desta empresa (ou não tem CPF/CNPJ). Escolha a pessoa de novo.' },
  MDFE_CITY_UNKNOWN: {
    status: 422,
    message: 'Um município do manifesto não está na tabela oficial do IBGE carregada no DZ23. Confira o código; nada foi enviado.',
  },
  FISCAL_ORIGIN_LOCKED: {
    status: 409,
    message: 'Este manifesto já tem um MDF-e em andamento ou autorizado e não pode ser alterado. Cancele o MDF-e (até 24 h) ou encerre-o e crie outro manifesto.',
  },
  FISCAL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  MDFE_CONCURRENT_UPDATE: { status: 409, message: 'O manifesto mudou enquanto você editava. Atualize a tela e faça a alteração de novo.' },
  MDFE_RNTRC_NOT_CONFIGURED: {
    status: 409,
    message: 'O RNTRC do transportador ainda não foi configurado no emissor para este estabelecimento. Peça ao suporte do emissor fiscal '
      + 'para guardar o RNTRC deste estabelecimento no cofre do emissor fiscal; o DZ23 confere de novo na próxima tentativa. Se este modelo sai pela '
      + 'Focus NFe, informe o RNTRC em Configurações fiscais > Transportador (RNTRC). Nada foi enviado.',
  },
  // FIX-O16 (item 1): o emissor não respondeu à pergunta do RNTRC (fora do ar ou conexão recusada) ≠ "não declarou". Falha fechada.
  MDFE_EMITTER_UNAVAILABLE: {
    status: 409,
    message: 'Não foi possível confirmar agora com o emissor fiscal se o RNTRC do transportador está guardado no cofre dele para este '
      + 'estabelecimento. Tente de novo em instantes; se continuar, confira a conexão do emissor em Configurações fiscais. Nada foi enviado.',
  },
  MDFE_NOT_AUTHORIZED: {
    status: 409,
    message: 'O evento só pode ser registrado em MDF-e autorizado. A situação do manifesto foi mantida.',
  },
  MDFE_ALREADY_CLOSED: { status: 409, message: 'Este MDF-e já está encerrado. Nada foi enviado.' },
  MDFE_CLOSE_PENDING: {
    status: 409,
    message: 'O encerramento deste MDF-e já foi pedido e aguarda a resposta da autoridade. O DZ23 consulta de novo sozinho.',
  },
  MDFE_DRIVER_ALREADY_INCLUDED: { status: 409, message: 'Este condutor já está no MDF-e. Nada foi enviado.' },
  MDFE_DFE_NOT_ALLOWED: {
    status: 409,
    message: 'A inclusão de DF-e só existe em MDF-e emitido com carregamento posterior. Para este MDF-e, os documentos já foram informados na emissão.',
  },
  MDFE_DFE_ALREADY_INCLUDED: { status: 409, message: 'Uma das NF-e já foi incluída neste MDF-e. Nada foi enviado.' },
  MDFE_CLOSE_WITHOUT_DFE: {
    status: 409,
    message: 'O MDF-e com carregamento posterior só pode ser encerrado depois de incluir ao menos uma NF-e (inclusão de DF-e). Nada foi enviado.',
  },
  MDFE_EVENT_PREVIEW_STALE: {
    status: 409,
    message: 'O MDF-e mudou depois da prévia. Abra a prévia de novo, confira os dados e confirme.',
  },
  MDFE_EVENT_INVALID: { status: 422, message: 'O pedido do evento tem dado fora da regra do MDF-e. Corrija o que está indicado e envie de novo.' },
} as const;

export type ManifestErrorCode = keyof typeof ERRORS;
export const MANIFEST_ERROR_CODES = Object.keys(ERRORS) as ManifestErrorCode[];

export function manifestErrorStatus(code: ManifestErrorCode): number {
  return ERRORS[code].status;
}

export interface ManifestProblem {
  field: string;
  problem: string;
  source?: string;
}

export class ManifestError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ManifestErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'ManifestError';
    this.statusCode = ERRORS[code].status;
  }
}
