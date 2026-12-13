/**
 * F2-E1: importação por planilha (CSV/XLSX) com prévia, erros por linha e lote desfazível.
 * Tabelas `data_import_batches` e `data_import_rows` (migração 20261202001400_f2_importacoes.sql).
 *
 * O arquivo enviado é dado NÃO confiável: tamanho, linhas, colunas e descompressão têm teto; fórmula
 * nunca é calculada (vira texto e a linha é recusada); macro e DOCTYPE são recusados; nada do
 * arquivo é gravado antes de passar pela validação da linha.
 */
/**
 * F3-C7: `finance-titles` (contas a pagar e a receber de outro ERP, com baixa do que já foi pago) e
 * `bank-opening-balances` (saldo inicial das contas) — sempre no FIM (o banco confere a lista na
 * migração 20261203001060).
 */
export const IMPORT_TARGETS = ['clientes', 'fornecedores', 'produtos', 'servicos', 'finance-titles', 'bank-opening-balances'] as const;
export type ImportTarget = (typeof IMPORT_TARGETS)[number];

/** `dz23` = modelo do DZ23; `planilha` = outra planilha qualquer. Os ERPs ficam para a E2. */
export const IMPORT_SOURCES = ['dz23', 'planilha', 'conta_azul', 'bling', 'omie', 'tiny'] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export const IMPORT_BATCH_STATUSES = ['previa', 'processando', 'concluida', 'parcial', 'desfeita', 'falhou'] as const;
export type ImportBatchStatus = (typeof IMPORT_BATCH_STATUSES)[number];

export const IMPORT_ROW_STATUSES = ['valida', 'invalida', 'duplicada', 'criada', 'atualizada', 'pulada'] as const;
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];

export const IMPORT_DUPLICATE_MODES = ['pular', 'atualizar'] as const;
export type ImportDuplicateMode = (typeof IMPORT_DUPLICATE_MODES)[number];

export const IMPORT_LIMITS = Object.freeze({
  /** Arquivo enviado. */
  maxFileBytes: 10 * 1024 * 1024,
  /** Linhas de dados (sem o cabeçalho). */
  maxRows: 20_000,
  /** Soma do que se descompacta do XLSX (teto contra "bomba" de ZIP). */
  maxUncompressedBytes: 50 * 1024 * 1024,
  maxColumns: 200,
  maxCellChars: 2_000,
  /** Gravação: cada bloco numa transação. */
  blockSize: 500,
  /** Erros na amostra da prévia. */
  sampleErrors: 20,
  rowsPageSizeMax: 200,
});

/** Linha lida da planilha: número da linha como o usuário vê (cabeçalho = 1) e as células em texto. */
export interface SheetRow {
  rowNumber: number;
  cells: string[];
  /** Colunas (índice 0) cuja célula era fórmula no XLSX: o texto é a fórmula, nunca o resultado. */
  formulaColumns: number[];
}

export interface ParsedSheet {
  kind: 'csv' | 'xlsx';
  rows: SheetRow[];
  delimiter?: ';' | ',' | '\t';
  encoding?: string;
}

/** Coluna da planilha → campo do destino (`null` = ignorar a coluna). */
export interface ColumnMapEntry {
  column: number;
  header: string;
  field: string | null;
}

export interface RowError {
  /** Cabeçalho da coluna como está na planilha; `null` quando o erro é da linha inteira. */
  column: string | null;
  field: string | null;
  message: string;
  code?: 'duplicate_sheet' | 'duplicate_database' | 'formula' | 'required' | 'fiscal_unknown' | 'fiscal_expired' | 'reference_unknown' | 'access_denied';
}

export interface ImportCounts {
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
}

export interface ImportCommitResult {
  status: ImportBatchStatus;
  created: number;
  updated: number;
  skipped: number;
  /** Linhas que não chegaram a ser gravadas por falha de um bloco (o lote fica `parcial` ou `falhou`). */
  failed: number;
  duplicateMode: ImportDuplicateMode;
  failure?: { code: string; message: string };
}

export interface ImportKeptReason {
  rowNumber: number;
  recordId: string;
  reason: 'EM_USO' | 'SEM_PERMISSAO';
  message: string;
}

export interface ImportUndoResult {
  removed: number;
  kept: number;
  keptReasons: ImportKeptReason[];
  /** Registros que o lote ATUALIZOU: atualização não se desfaz (o histórico do registro mostra o antes). */
  updatedNotReverted: number;
}

export interface ImportBatch {
  id: string;
  target: ImportTarget;
  source: ImportSource;
  status: ImportBatchStatus;
  fileName: string;
  fileSha256: string;
  counts: ImportCounts;
  createdCount: number;
  updatedCount: number;
  columnMap: ColumnMapEntry[];
  duplicateMode: ImportDuplicateMode | null;
  commitKey: string | null;
  commitResult: ImportCommitResult | null;
  undoResult: ImportUndoResult | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImportRow {
  rowNumber: number;
  status: ImportRowStatus;
  errors: RowError[];
  /** Células como vieram (para remapear e para o CSV de erros). */
  raw: string[];
  /** Colunas (índice 0) que eram fórmula no XLSX (a linha é recusada; o remapeamento mantém a recusa). */
  formulaColumns: number[];
  normalized: Record<string, unknown> | null;
  recordId: string | null;
}

export type ImportScope = { tenantId: string; companyId: string };

export type NewImportBatch = Omit<ImportBatch, 'id' | 'createdBy' | 'createdAt' | 'updatedAt' | 'createdCount' | 'updatedCount'
  | 'duplicateMode' | 'commitKey' | 'commitResult' | 'undoResult' | 'status'> & { id?: string };

export type ImportBatchPatch = Partial<Pick<ImportBatch, 'status' | 'counts' | 'createdCount' | 'updatedCount' | 'columnMap'
  | 'duplicateMode' | 'commitKey' | 'commitResult' | 'undoResult'>>;

export interface ImportRowUpdate {
  rowNumber: number;
  status: ImportRowStatus;
  errors: RowError[];
  normalized: Record<string, unknown> | null;
  recordId: string | null;
}

export interface ImportRowsQuery {
  statuses?: readonly ImportRowStatus[];
  page: number;
  pageSize: number;
}

/**
 * Lotes e linhas. Leituras abrem a própria transação no escopo da empresa (RLS); escritas rodam na
 * transação de quem chama (`tx`), junto com os registros do destino e a trilha de auditoria.
 */
export interface ImportRepository<Tx> {
  /** F4-H5 (F3 B1): fuso de negócio da empresa (sem isto: America/Sao_Paulo). */
  businessTimeZone?(tx: Tx, scope: ImportScope): Promise<string>;
  insertBatch(tx: Tx, scope: ImportScope, batch: NewImportBatch, actorId: string): Promise<ImportBatch>;
  insertRows(tx: Tx, scope: ImportScope, batchId: string, rows: readonly ImportRow[], actorId: string): Promise<void>;
  getBatch(scope: ImportScope, id: string): Promise<ImportBatch | null>;
  /** Trava o lote na transação (SELECT ... FOR UPDATE) e devolve o estado travado. */
  lockBatch(tx: Tx, scope: ImportScope, id: string): Promise<ImportBatch | null>;
  updateBatch(tx: Tx, scope: ImportScope, id: string, patch: ImportBatchPatch, actorId: string): Promise<ImportBatch>;
  listRows(scope: ImportScope, batchId: string, query: ImportRowsQuery): Promise<{ items: ImportRow[]; total: number }>;
  updateRows(tx: Tx, scope: ImportScope, batchId: string, updates: readonly ImportRowUpdate[], actorId: string): Promise<void>;
  /** Quantas linhas do lote em cada estado (o resultado da gravação sai daqui, não de contador em memória). */
  countRows(scope: ImportScope, batchId: string): Promise<Record<ImportRowStatus, number>>;
}

export type ImportErrorCode =
  | 'IMPORT_FILE_TOO_LARGE'
  | 'IMPORT_FILE_EMPTY'
  | 'IMPORT_FILE_INVALID'
  | 'IMPORT_FILE_TYPE_UNSUPPORTED'
  | 'IMPORT_FILE_ACTIVE_CONTENT'
  | 'IMPORT_FILE_REQUIRED'
  | 'IMPORT_MULTIPART_REQUIRED'
  | 'IMPORT_TOO_MANY_ROWS'
  | 'IMPORT_TOO_MANY_COLUMNS'
  | 'IMPORT_CELL_TOO_LONG'
  | 'IMPORT_BATCH_NOT_FOUND'
  | 'IMPORT_TEMPLATE_NOT_FOUND'
  | 'IMPORT_MAPPING_INVALID'
  | 'IMPORT_MAPPING_LOCKED'
  | 'IMPORT_IN_PROGRESS'
  | 'IMPORT_ALREADY_COMMITTED'
  | 'IMPORT_UNDONE'
  | 'IMPORT_NOTHING_TO_COMMIT'
  | 'IMPORT_TARGET_UNAVAILABLE';

const DEFAULTS: Readonly<Record<ImportErrorCode, { status: number; message: string }>> = {
  IMPORT_FILE_TOO_LARGE: { status: 413, message: 'Arquivo grande demais: o limite é 10 MB (e 50 MB descompactado, no .xlsx). Divida a planilha em partes menores.' },
  IMPORT_FILE_EMPTY: { status: 422, message: 'A planilha está vazia. Confira se enviou o arquivo certo, com o cabeçalho na primeira linha.' },
  IMPORT_FILE_INVALID: { status: 422, message: 'Não conseguimos ler este arquivo. Abra no Excel ou no Google Planilhas e salve de novo como .xlsx ou .csv.' },
  IMPORT_FILE_TYPE_UNSUPPORTED: { status: 415, message: 'Tipo de arquivo não aceito. Envie .xlsx ou .csv (no Excel: Arquivo > Salvar como).' },
  IMPORT_FILE_ACTIVE_CONTENT: { status: 422, message: 'Arquivo com macro não é aceito. Salve como .xlsx (sem macro) ou .csv e envie de novo.' },
  IMPORT_FILE_REQUIRED: { status: 400, message: 'Escolha o arquivo da planilha (.xlsx ou .csv) para enviar.' },
  IMPORT_MULTIPART_REQUIRED: { status: 400, message: 'Envie a planilha como formulário de arquivo (multipart/form-data), com os campos file e target.' },
  IMPORT_TOO_MANY_ROWS: { status: 422, message: 'A planilha tem mais de 20.000 linhas. Divida em partes menores e importe uma de cada vez.' },
  IMPORT_TOO_MANY_COLUMNS: { status: 422, message: 'A planilha tem mais de 200 colunas. Apague as colunas que não vai importar e envie de novo.' },
  IMPORT_CELL_TOO_LONG: { status: 422, message: 'Uma célula tem mais de 2.000 caracteres. Encurte o texto e envie de novo.' },
  IMPORT_BATCH_NOT_FOUND: { status: 404, message: 'Importação não encontrada nesta empresa. Volte para a lista de importações.' },
  IMPORT_TEMPLATE_NOT_FOUND: { status: 404, message: 'Modelo não encontrado. Use clientes, fornecedores, produtos, servicos, finance-titles ou bank-opening-balances.' },
  IMPORT_MAPPING_INVALID: { status: 422, message: 'Mapeamento inválido: cada campo só pode vir de uma coluna, e só existem os campos da lista. Revise e salve de novo.' },
  IMPORT_MAPPING_LOCKED: { status: 409, message: 'Esta importação já foi gravada ou desfeita: o mapeamento não muda mais. Envie a planilha de novo para começar outra.' },
  IMPORT_IN_PROGRESS: { status: 409, message: 'Esta importação já está sendo gravada. Aguarde alguns instantes e atualize a tela.' },
  IMPORT_ALREADY_COMMITTED: { status: 409, message: 'Esta importação já foi gravada. Para importar de novo, envie a planilha outra vez.' },
  IMPORT_UNDONE: { status: 409, message: 'Esta importação foi desfeita. Para importar de novo, envie a planilha outra vez.' },
  IMPORT_NOTHING_TO_COMMIT: { status: 422, message: 'Nenhuma linha válida para gravar. Corrija os erros (baixe o CSV de erros) e envie de novo.' },
  IMPORT_TARGET_UNAVAILABLE: { status: 503, message: 'Este tipo de importação ainda não está disponível neste ambiente. Tente de novo mais tarde ou fale com o suporte.' },
};

/** `{ code, message }` com a próxima ação e o status HTTP; o tratador de erros devolve como veio. */
export class ImportError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ImportErrorCode, message?: string, readonly details: Record<string, unknown> = {}) {
    super(message ?? DEFAULTS[code].message);
    this.name = 'ImportError';
    this.statusCode = DEFAULTS[code].status;
  }
}

/** Valor que uma planilha poderia executar como fórmula ao reabrir (CSV injection). */
export function isFormulaLike(value: string): boolean {
  return /^[=+\-@\t\r]/u.test(value);
}
