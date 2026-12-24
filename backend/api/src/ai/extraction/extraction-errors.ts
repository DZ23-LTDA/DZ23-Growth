/** F7-C4: os erros da leitura de arquivo pela Sofia. A mensagem diz à pessoa o que fazer; nunca repete o conteúdo do arquivo. */
const ERRORS = {
  SOFIA_FILE_REQUIRED: [400, 'Envie um arquivo no campo file.'],
  SOFIA_FILE_EMPTY: [400, 'O arquivo está vazio. Escolha outro.'],
  SOFIA_FILE_TOO_LARGE: [413, 'O arquivo é grande demais. PDF até 5 MB, XML até 1 MB, foto e áudio até 10 MB.'],
  SOFIA_FILE_TYPE_NOT_SUPPORTED: [415, 'Este tipo de arquivo não é aceito. Envie XML da nota, PDF, foto (PNG ou JPEG) ou áudio.'],
  SOFIA_FILE_TYPE_MISMATCH: [415, 'O conteúdo não é do tipo que o arquivo diz ser. Envie o arquivo original.'],
  SOFIA_FILE_UNREADABLE: [422, 'Não deu para abrir o arquivo. Baixe o original de novo e reenvie.'],
  SOFIA_FILE_ENCRYPTED: [422, 'O PDF tem senha. Salve uma cópia sem senha e reenvie.'],
  SOFIA_FILE_TOO_COMPLEX: [422, 'O PDF é grande demais para ler. Envie só as páginas da conta.'],
  SOFIA_FILE_READ_TIMEOUT: [422, 'A leitura demorou demais. Tente um arquivo menor ou lance a conta à mão.'],
  SOFIA_FILE_NOT_AN_INVOICE: [422, 'Este XML não é uma nota fiscal. Envie o XML da nota.'],
  SOFIA_FILE_HOMOLOGATION: [422, 'Esta nota é de teste (homologação) e não vira conta.'],
  SOFIA_FILE_STORAGE_UNAVAILABLE: [503, 'O armazenamento de arquivos não respondeu. Envie de novo em instantes.'],
  SOFIA_FILE_ALREADY_SENT: [409, 'Este arquivo já foi enviado por outra pessoa da empresa.'],
  SOFIA_READER_BUSY: [503, 'Há muitos arquivos em leitura. Tente de novo em instantes.'],
  SOFIA_EXTRACTION_FIELDS_INVALID: [422, 'Confira os campos: há dado faltando ou fora do formato.'],
  SOFIA_EXTRACTION_NOT_FOUND: [404, 'Leitura não encontrada.'],
  SOFIA_EXTRACTION_STATE_CONFLICT: [409, 'Esta leitura já foi concluída ou ainda não terminou. Atualize a tela.'],
  SOFIA_EXTRACTION_PREVIEW_STALE: [409, 'Os dados mudaram depois da prévia. Confira a nova prévia antes de confirmar.'],
  SOFIA_EXTRACTION_HUMAN_REQUIRED: [403, 'Só uma pessoa, com a própria sessão, confere e confirma a leitura.'],
  SOFIA_EXTRACTION_FORBIDDEN: [403, 'Você não tem permissão para esta ação.'],
} as const satisfies Record<string, readonly [number, string]>;

export type ExtractionErrorCode = keyof typeof ERRORS;
export const EXTRACTION_ERROR_CODES = Object.freeze(Object.keys(ERRORS)) as readonly ExtractionErrorCode[];

export class ExtractionError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ExtractionErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code][1]);
    this.name = 'ExtractionError';
    this.statusCode = ERRORS[code][0];
  }
}
