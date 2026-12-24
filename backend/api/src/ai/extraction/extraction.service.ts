import { createHash, randomUUID } from 'node:crypto';

import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../../../../shared/src/boleto.js';
import { businessToday } from '../../../../shared/src/business-date.js';
import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { canonicalJson, sha256 } from '../../agent-executions/action-preview.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { ATTACHMENT_MIMES } from '../../finance/ledger/ledger.types.js';
import { isRestrictedVisibility, titleVisibilities, titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { FinanceTitlesService } from '../../finance/ledger/titles.service.js';
import { cleanExternalText, detectSuspicion } from '../safety/index.js';
import { ExtractionError } from './extraction-errors.js';
import { FIELD_NAMES, emptyField, readFieldsFromText } from './field-validators.js';
import { detectMediaType, readLocally } from './local-readers.js';
import { MEDIA_READ_TIMEOUT_MS, externalReadingDecision } from './media-reader.port.js';

import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { AttachmentMime } from '../../finance/ledger/ledger.types.js';
import type { FinanceAttachmentStore, FinanceTitlesBackend, TitlesContext } from '../../finance/ledger/titles.service.js';
import type { DeclaredDocumentKind, SuspicionSignal } from '../safety/index.js';
import type { ExtractionMessageCode, ExtractionReader, ExtractionRecord, ExtractionRepository } from './extraction.repository.js';
import type { ExtractionField } from './field-validators.js';
import type { LocalReadOptions, MediaType, ReadInstallment } from './local-readers.js';
import type { MediaReaderPort } from './media-reader.port.js';

/**
 * F7-C4 (REQ-F7-015, 017, 018 e 065; ADR-0010 §4.3): do arquivo ao título em aberto, com uma pessoa no meio.
 *
 * - `submit`: confere tipo e tamanho ANTES de ler, grava `lendo`, guarda o arquivo e lê FORA de transação, e grava o que achou. Não
 *   existe caminho daqui para um lançamento.
 * - `confirm` sem `previewHash`: devolve a prévia do título exato que será criado e não grava nada. Com o hash da prévia: numa transação
 *   só, cria UM título em aberto pelo serviço de títulos da F3, liga o arquivo já guardado e fecha a leitura. Qualquer mudança nos
 *   campos, no arquivo ou nos avisos muda o hash → 409 com a prévia nova.
 * - Repetido: mesmo arquivo → a mesma leitura; mesma nota ou mesmo boleto por outro arquivo → aviso na prévia (a pessoa decide).
 * - Privacidade: os trechos lidos somem ao confirmar ou recusar, e o arquivo some ao recusar ou falhar. Trilha só com códigos e ids.
 */
export type ExtractionContext = TitlesContext;
export type SubmitInput = {
  content: Buffer;
  fileName: string;
  declaredType: string | null;
  /** O que a PESSOA disse que é. */
  documentKind: DeclaredDocumentKind | null;
  /** Vale só para este envio. */
  allowExternalReading: boolean;
};
export type ConfirmFields = {
  direction: FinanceDirection;
  amountCents: number;
  installments: ReadInstallment[];
  description: string;
  categoryId: string;
  costCenterId: string | null;
  partyId: string | null;
  documentNumber: string | null;
  competenceDate: string;
  boletoLine: string | null;
};
export type PreviewWarning = 'documento_ja_lancado' | 'valor_diferente_do_boleto' | 'vencimento_diferente_do_boleto' | 'vencimento_passado';
export type ExtractionPreview = { extractionId: string; title: ConfirmFields; attached: boolean; warnings: PreviewWarning[] };
export type ConfirmResult =
  | { confirmed: false; preview: ExtractionPreview; previewHash: string }
  | { confirmed: true; extractionId: string; documentId: string; attached: boolean; replayed: boolean };
export type ExtractionView = Pick<ExtractionRecord, 'id' | 'status' | 'documentKind' | 'mediaType' | 'fileName' | 'sizeBytes' | 'reader' | 'fields' | 'installments' | 'documentId' | 'createdBy' | 'createdAt'>
  & { message: { code: ExtractionMessageCode; text: string } | null };

export const STALE_READING_MS = 120_000;
export const MAX_EXTRACTION_INSTALLMENTS = 120;

const TYPE_IT = 'Digite os dados';
const MESSAGES: Partial<Record<ExtractionMessageCode, string>> = {
  digite_os_dados: `${TYPE_IT}: não achamos texto que dê para ler neste arquivo.`,
  sem_leitor: `${TYPE_IT}: a leitura de foto e áudio não está ligada.`,
  tipo_nao_informado: `${TYPE_IT}: sem dizer que documento é este, ele não sai do sistema para ser lido.`,
  documento_bancario: `${TYPE_IT} ou o código de barras: documento bancário nunca sai do sistema.`,
  sem_autorizacao: `${TYPE_IT}: a leitura fora do sistema não foi autorizada neste envio.`,
  provedor_nao_autorizado: `${TYPE_IT}: o leitor configurado não está autorizado.`,
  leitor_indisponivel: `${TYPE_IT}: o leitor de foto e áudio não respondeu.`,
};

type Reading = { reader: ExtractionReader | null; fields: ExtractionField[]; installments: ReadInstallment[]; messageCode: ExtractionMessageCode | null; suspicion: SuspicionSignal[]; externalProvider: string | null };

export type ExtractionServiceOptions<Tx> = {
  titles: FinanceTitlesBackend<Tx>;
  repository: ExtractionRepository<Tx>;
  files: FinanceAttachmentStore;
  mediaReader: MediaReaderPort | null;
  now?: () => Date;
  pdf?: LocalReadOptions['pdf'];
};

export class ExtractionService<Tx = unknown> {
  private readonly now: () => Date;

  constructor(private readonly options: ExtractionServiceOptions<Tx>) {
    this.now = options.now ?? (() => new Date());
  }

  async submit(context: ExtractionContext, input: SubmitInput): Promise<ExtractionView & { reused: boolean }> {
    const mediaType = detectMediaType(input.content, input.declaredType);
    const id = randomUUID();
    const started = await this.options.titles.transaction(context.scope, async (tx) => {
      const at = this.now();
      const today = businessToday(at, await businessTimeZoneOf(this.options.titles.setup, tx, context.scope));
      const { created, record } = await this.options.repository.start(tx, context.scope, {
        id, documentKind: input.documentKind, mediaType, sha256: createHash('sha256').update(input.content).digest('hex'), sizeBytes: input.content.length,
        storageKey: storageKeyOf(context, id), fileName: fileNameOf(input.fileName, mediaType), createdBy: context.actorId,
      }, at.toISOString());
      if (created) return { record, read: true, today };
      if (!this.visible(context, record)) throw new ExtractionError('SOFIA_FILE_ALREADY_SENT');
      if (record.status !== 'lendo' || at.getTime() - Date.parse(record.updatedAt) < STALE_READING_MS) return { record, read: false, today };
      // Quem lia parou no meio (queda do servidor): outra tentativa assume, e a antiga não grava mais.
      const taken = await this.options.repository.update(tx, context.scope, record, { attempt: record.attempt + 1 }, at.toISOString());
      return { record: taken ?? record, read: taken !== null, today };
    });
    if (!started.read) return { ...viewOf(started.record), reused: true };

    const { record } = started;
    let reading: Reading;
    try {
      reading = await this.storeAndRead(record, input, started.today);
    } catch (error) {
      await this.fail(context, record, error);
      throw error;
    }
    return this.options.titles.transaction(context.scope, async (tx) => {
      const saved = await this.options.repository.update(tx, context.scope, record,
        { status: 'aguardando_conferencia', reader: reading.reader, fields: reading.fields, installments: reading.installments, messageCode: reading.messageCode }, this.now().toISOString());
      if (!saved) return { ...viewOf(await this.visibleRecord(tx, context, record.id)), reused: true };
      await this.audit(tx, context, 'sofia.extraction.create', record.id, 'Arquivo lido para conferência', {
        mediaType: record.mediaType, documentKind: record.documentKind, sizeBytes: record.sizeBytes, reader: reading.reader, messageCode: reading.messageCode,
        externalProvider: reading.externalProvider, suspicion: reading.suspicion,
      });
      return { ...viewOf(saved), reused: false };
    });
  }

  async get(context: ExtractionContext, id: string): Promise<ExtractionView> {
    return this.options.titles.transaction(context.scope, async (tx) => viewOf(await this.visibleRecord(tx, context, id)));
  }

  async confirm(context: ExtractionContext, id: string, input: { fields: ConfirmFields; previewHash: string | null }): Promise<ConfirmResult> {
    return this.options.titles.transaction(context.scope, async (tx): Promise<ConfirmResult> => {
      const record = await this.visibleRecord(tx, context, id, true);
      if (titleVisibilityFor(context.actorId, context.access, input.fields.direction, 'create') === null) throw new ExtractionError('SOFIA_EXTRACTION_FORBIDDEN');
      const attached = isAttachable(record.mediaType);
      if (record.status === 'confirmada' && record.documentId !== null && input.previewHash !== null && input.previewHash === record.previewHash) {
        return { confirmed: true, extractionId: record.id, documentId: record.documentId, attached, replayed: true };
      }
      if (record.status !== 'aguardando_conferencia') throw new ExtractionError('SOFIA_EXTRACTION_STATE_CONFLICT');

      const at = this.now();
      const today = businessToday(at, await businessTimeZoneOf(this.options.titles.setup, tx, context.scope));
      const title = normalizeFields(input.fields);
      const accessKey = record.fields.find((field) => field.name === 'accessKey')?.value ?? null;
      const refs = [accessKey, title.boletoLine].filter((ref): ref is string => typeof ref === 'string').map((ref) => sha256(ref));
      await this.options.repository.lockRefs(tx, context.scope, refs);
      const repeated = await this.options.repository.confirmedWithRefs(tx, context.scope, refs, record.id)
        || (typeof accessKey === 'string' && await this.options.repository.receivedNoteHasPayable(tx, context.scope, accessKey));
      const preview: ExtractionPreview = { extractionId: record.id, title, attached, warnings: warningsOf(title, today, repeated) };
      const previewHash = sha256(canonicalJson({ v: 1, sha256: record.sha256, preview }));
      if (input.previewHash === null) return { confirmed: false, preview, previewHash };
      if (input.previewHash !== previewHash) throw new ExtractionError('SOFIA_EXTRACTION_PREVIEW_STALE', { preview, previewHash });

      const documentId = await this.createTitle(tx, context, record, title);
      if (attached) await this.attachFile(tx, context, record, documentId);
      const saved = await this.options.repository.update(tx, context.scope, record, {
        status: 'confirmada', fields: [], installments: [], messageCode: null, documentId, documentRefs: refs, previewHash, concludedBy: context.actorId, concludedAt: at.toISOString(),
      }, at.toISOString());
      if (!saved) throw new ExtractionError('SOFIA_EXTRACTION_STATE_CONFLICT');
      await this.audit(tx, context, 'sofia.extraction.confirm', record.id, 'Leitura conferida e lançada', { documentId, attached, warnings: preview.warnings });
      return { confirmed: true, extractionId: record.id, documentId, attached, replayed: false };
    });
  }

  /** Descarta a leitura: apaga os trechos e o arquivo, e o mesmo arquivo pode ser enviado de novo. */
  async refuse(context: ExtractionContext, id: string): Promise<ExtractionView> {
    const record = await this.options.titles.transaction(context.scope, async (tx) => {
      const current = await this.visibleRecord(tx, context, id, true);
      if (current.status === 'recusada') return current;
      const at = this.now().toISOString();
      const saved = current.status !== 'aguardando_conferencia' ? null
        : await this.options.repository.update(tx, context.scope, current, { status: 'recusada', fields: [], installments: [], messageCode: null, concludedBy: context.actorId, concludedAt: at }, at);
      if (!saved) throw new ExtractionError('SOFIA_EXTRACTION_STATE_CONFLICT');
      await this.audit(tx, context, 'sofia.extraction.refuse', id, 'Leitura recusada', {});
      return saved;
    });
    await this.deleteFile(context, record);
    return viewOf(record);
  }

  /* ------------------------------------------------------------- leitura */

  private async storeAndRead(record: ExtractionRecord, input: SubmitInput, today: string): Promise<Reading> {
    try {
      await this.options.files.put({ key: record.storageKey, body: input.content, contentType: record.mediaType });
    } catch {
      throw new ExtractionError('SOFIA_FILE_STORAGE_UNAVAILABLE');
    }
    if (record.mediaType === 'application/pdf' || record.mediaType === 'application/xml') {
      const { message, ...local } = await readLocally(input.content, record.mediaType, { today, ...(this.options.pdf ? { pdf: this.options.pdf } : {}) });
      return { ...local, messageCode: message, externalProvider: null };
    }
    return this.readMedia(record, input, today);
  }

  private async readMedia(record: ExtractionRecord, input: SubmitInput, today: string): Promise<Reading> {
    const reader = this.options.mediaReader;
    const media = record.mediaType.startsWith('audio/') ? 'audio' as const : 'foto' as const;
    const nothing = (messageCode: ExtractionMessageCode, externalProvider: string | null = null): Reading =>
      ({ reader: null, fields: FIELD_NAMES.map((name) => emptyField(name)), installments: [], messageCode, suspicion: [], externalProvider });
    const decision = externalReadingDecision({ reader, media, documentKind: input.documentKind, authorized: input.allowExternalReading });
    if (!decision.allowed) return nothing(decision.reason);
    if (!reader) return nothing('sem_leitor');
    let lines: string[];
    try {
      ({ lines } = await reader.read({ media, type: record.mediaType, content: input.content }, AbortSignal.timeout(MEDIA_READ_TIMEOUT_MS)));
    } catch {
      return nothing('leitor_indisponivel', reader.provider);
    }
    if (lines.length === 0) return nothing('digite_os_dados', reader.provider);
    // Nada lido fora do sistema conta como conferido, nem com o dígito verificador certo.
    const fields = readFieldsFromText(lines, { today }).map((field): ExtractionField =>
      (field.value === null && field.candidates.length === 0 ? field : { ...field, status: 'precisa_conferir', confidence: 'baixa', reasons: [...field.reasons, 'leitura_externa'] }));
    return { reader: reader.simulated ? 'simulador' : 'provedor', fields, installments: [], messageCode: null, suspicion: detectSuspicion(lines), externalProvider: reader.provider };
  }

  /** Marca `falhou` e solta o arquivo. Se outra tentativa já assumiu, não mexe em nada. */
  private async fail(context: ExtractionContext, record: ExtractionRecord, error: unknown): Promise<void> {
    try {
      const code = error instanceof ExtractionError ? error.code : 'SOFIA_FILE_UNREADABLE';
      const failed = await this.options.titles.transaction(context.scope, (tx) =>
        this.options.repository.update(tx, context.scope, record, { status: 'falhou', messageCode: code }, this.now().toISOString()));
      if (failed) await this.deleteFile(context, record);
    } catch (cleanup) {
      // Fica `lendo` e outra tentativa assume depois do prazo; o erro que a pessoa vê é o da leitura.
      context.warn?.('leitura não marcada como falha', { extractionId: record.id, error: cleanup instanceof Error ? cleanup.name : 'desconhecido' });
    }
  }

  private async deleteFile(context: ExtractionContext, record: ExtractionRecord): Promise<void> {
    await this.options.files.delete(record.storageKey).catch(() => context.warn?.('arquivo de leitura órfão no armazenamento', { extractionId: record.id }));
  }

  /* --------------------------------------------------------- título e anexo */

  /** O serviço de títulos da F3, preso à transação que já está aberta. */
  private async createTitle(tx: Tx, context: ExtractionContext, record: ExtractionRecord, title: ConfirmFields): Promise<string> {
    const { titles } = this.options;
    const service = new FinanceTitlesService<Tx>({
      backend: { ...titles, transaction: (_scope, work) => work(tx) }, attachments: this.options.files, charges: null, now: this.now,
    });
    const created = await service.createDocument(context, {
      direction: title.direction, description: title.description, competenceDate: title.competenceDate, installments: title.installments,
      allocations: [{ categoryId: title.categoryId, amountCents: title.amountCents, ...(title.costCenterId ? { costCenterId: title.costCenterId } : {}) }],
      ...(title.partyId ? { partyId: title.partyId } : {}), ...(title.documentNumber ? { documentNumber: title.documentNumber } : {}),
      ...(title.boletoLine ? { notes: `Linha digitável: ${title.boletoLine}` } : {}), idempotencyKey: `sofia-extraction:${record.id}`,
    });
    return created.document.id;
  }

  private async attachFile(tx: Tx, context: ExtractionContext, record: ExtractionRecord, documentId: string): Promise<void> {
    const id = randomUUID();
    const mime = record.mediaType as AttachmentMime;
    await this.options.titles.ledger.insertAttachment(tx, context.scope, { id, documentId, storageKey: record.storageKey, fileName: record.fileName, mime, sizeBytes: record.sizeBytes, createdBy: context.actorId });
    await context.audit({ action: 'finance.attachment.create', resource: 'fin_document_attachments', recordId: id, scope: context.scope,
      summary: 'Anexo incluído no título pela leitura conferida', after: { documentId, mime, sizeBytes: record.sizeBytes } }, this.options.titles.auditTransaction(tx));
  }

  /* ------------------------------------------------------------- acesso */

  private visible(context: ExtractionContext, record: ExtractionRecord): boolean {
    if (record.createdBy === context.actorId) return true;
    const { receber, pagar } = titleVisibilities(context.actorId, context.access, 'view');
    return !isRestrictedVisibility(receber) || !isRestrictedVisibility(pagar);
  }

  private async visibleRecord(tx: Tx, context: ExtractionContext, id: string, lock = false): Promise<ExtractionRecord> {
    const record = await this.options.repository.find(tx, context.scope, id, { lock });
    if (!record || !this.visible(context, record)) throw new ExtractionError('SOFIA_EXTRACTION_NOT_FOUND');
    return record;
  }

  private audit(tx: Tx, context: ExtractionContext, action: string, recordId: string, summary: string, after: Record<string, unknown>): Promise<void> {
    return context.audit({ action, resource: 'sofia_extractions', recordId, scope: context.scope, summary, after }, this.options.titles.auditTransaction(tx));
  }
}

/* ------------------------------------------------------------------ regras */

const isAttachable = (type: MediaType): boolean => (ATTACHMENT_MIMES as readonly string[]).includes(type);
const segment = (value: string) => (/^[\w-]{1,200}$/u.test(value) ? value : Buffer.from(value, 'utf8').toString('hex').slice(0, 200));
const storageKeyOf = ({ scope }: ExtractionContext, id: string): string => `tenants/${segment(scope.tenantId)}/companies/${segment(scope.companyId)}/sofia/extractions/${id}`;

function fileNameOf(raw: string, type: MediaType): string {
  const name = raw.replace(/^.*[\\/]/u, '').replace(/[\p{Cc}\p{Cf}"]/gu, '').trim().slice(0, 200);
  return name || `arquivo.${type.split('/')[1]}`;
}

/** Confere o que a pessoa mandou e devolve a forma única que entra no hash. `details.fields` diz onde está o problema. */
function normalizeFields(input: ConfirmFields): ConfirmFields {
  const clean = (value: string | null) => (value === null ? null : cleanExternalText(value).replace(/\s+/gu, ' ').trim() || null);
  const money = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= MAX_MONEY_CENTS;
  const description = clean(input.description) ?? '';
  const boletoLine = input.boletoLine === null ? null : normalizeLinhaDigitavel(input.boletoLine) || null;
  const total = input.installments.reduce((sum, item) => sum + item.amountCents, 0);
  const problems: Array<keyof ConfirmFields> = [];
  if (!money(input.amountCents)) problems.push('amountCents');
  if (input.installments.length < 1 || input.installments.length > MAX_EXTRACTION_INSTALLMENTS || total !== input.amountCents
    || input.installments.some((item) => !money(item.amountCents) || !isValidIsoDate(item.dueDate))) problems.push('installments');
  if (description.length < 1 || description.length > 300) problems.push('description');
  if (!isValidIsoDate(input.competenceDate)) problems.push('competenceDate');
  if (boletoLine !== null && !isValidLinhaDigitavel(boletoLine)) problems.push('boletoLine');
  if (problems.length > 0) throw new ExtractionError('SOFIA_EXTRACTION_FIELDS_INVALID', { fields: problems });
  return {
    direction: input.direction, amountCents: input.amountCents, installments: input.installments.map(({ dueDate, amountCents }) => ({ dueDate, amountCents })), description,
    categoryId: input.categoryId.toLowerCase(), costCenterId: input.costCenterId?.toLowerCase() ?? null, partyId: input.partyId?.toLowerCase() ?? null,
    documentNumber: clean(input.documentNumber), competenceDate: input.competenceDate, boletoLine,
  };
}

function warningsOf(title: ConfirmFields, today: string, repeated: boolean): PreviewWarning[] {
  const warnings: PreviewWarning[] = [];
  if (repeated) warnings.push('documento_ja_lancado');
  if (title.boletoLine !== null) {
    const amount = boletoAmountCents(title.boletoLine);
    const due = boletoDueDate(title.boletoLine, today);
    // O boleto paga o total ou uma das parcelas.
    if (amount !== null && amount !== title.amountCents && !title.installments.some((item) => item.amountCents === amount)) warnings.push('valor_diferente_do_boleto');
    if (due !== null && !title.installments.some((item) => item.dueDate === due)) warnings.push('vencimento_diferente_do_boleto');
  }
  if (title.installments.some((item) => item.dueDate < today)) warnings.push('vencimento_passado');
  return warnings;
}

function viewOf(record: ExtractionRecord): ExtractionView {
  const { id, status, documentKind, mediaType, fileName, sizeBytes, reader, fields, installments, documentId, createdBy, createdAt, messageCode } = record;
  const text = messageCode === null ? null : MESSAGES[messageCode] ?? 'A leitura falhou. Envie o arquivo de novo ou lance a conta à mão.';
  return { id, status, documentKind, mediaType, fileName, sizeBytes, reader, fields, installments, documentId, createdBy, createdAt, message: messageCode === null || text === null ? null : { code: messageCode, text } };
}
