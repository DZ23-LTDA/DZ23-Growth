import { successResponse } from '../../core/responses.js';
import { FinanceTitlesError } from '../../finance/ledger/titles.service.js';
import {
  amountDueQuery,
  attachmentParams,
  cancelInstallmentsBody,
  createDocumentBody,
  emptyBody,
  idParams,
  listQuery,
  partyTitlesQuery,
  renegotiationBody,
  rescheduleBody,
  reverseSettlementBody,
  reverseTransferBody,
  settleBody,
  suggestionQuery,
  transferBody,
  updateDocumentBody,
} from './titles.schemas.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DocumentPatchInput, InstallmentPlan } from '../../finance/ledger/ledger.service.js';
import type { CreateTitleInput, FinanceTitlesService, TitlesContext } from '../../finance/ledger/titles.service.js';

type RenegotiationInput = { installmentIds: string[]; adjustmentCents: number; reason: string; installments: InstallmentPlan; idempotencyKey: string };

/**
 * F3-B5: tratadores da API de títulos. Cada um roda DEPOIS das barreiras de acesso (preValidation no
 * plugin): valida com zod (400), monta o contexto da requisição (empresa, ator, perfil e a trilha presa a
 * ela) e chama o serviço. Criações respondem 201 (repetição com a mesma chave: 200).
 */
export type TitlesHandlerDeps = {
  service: FinanceTitlesService<unknown>;
  /** Empresa, ator, perfil e trilha da requisição (lança 401/403 se a sessão não serve). */
  contextOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Promise<TitlesContext>;
};

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** Tira `undefined` em toda a profundidade (o zod devolve opcionais ausentes como chave com `undefined`). */
function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).map(([name, entry]) => [name, withoutUndefined(entry)]));
  }
  return value;
}

const created = (reply: FastifyReply, request: FastifyRequest, replayed: boolean, data: Record<string, unknown>) =>
  reply.status(replayed ? 200 : 201).send(successResponse(data, request.id));

export function titleHandlers(deps: TitlesHandlerDeps) {
  const { service } = deps;
  const read = (request: FastifyRequest) => deps.contextOf(request, 'workspace:data:read');
  const write = (request: FastifyRequest) => deps.contextOf(request, 'workspace:data:write');
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  return {
    list: async (request: FastifyRequest) => {
      const context = await read(request);
      const query = listQuery.parse(request.query ?? {});
      return successResponse(await service.list(context, exact(query)), request.id);
    },

    partyTitles: async (request: FastifyRequest) => {
      const context = await read(request);
      const partyId = idOf(request);
      const query = partyTitlesQuery.parse(request.query ?? {});
      return successResponse(await service.list(context, exact({ ...query, partyId })), request.id);
    },

    createDocument: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const body = createDocumentBody.parse(request.body);
      const { replayed, ...document } = await service.createDocument(context, withoutUndefined(body) as CreateTitleInput);
      return created(reply, request, replayed, { document });
    },

    getDocument: async (request: FastifyRequest) => {
      const context = await read(request);
      return successResponse({ document: await service.getDocument(context, idOf(request)) }, request.id);
    },

    updateDocument: async (request: FastifyRequest) => {
      const context = await write(request);
      const id = idOf(request);
      const body = updateDocumentBody.parse(request.body ?? {});
      return successResponse({ document: await service.updateDocument(context, id, withoutUndefined(body) as DocumentPatchInput) }, request.id);
    },

    cloneDocument: async (request: FastifyRequest) => {
      const context = await read(request);
      const id = idOf(request);
      emptyBody.parse(request.body ?? undefined);
      return successResponse({ draft: await service.cloneDocument(context, id) }, request.id);
    },

    amountDue: async (request: FastifyRequest) => {
      const context = await read(request);
      const id = idOf(request);
      const query = amountDueQuery.parse(request.query ?? {});
      return successResponse({ amountDue: await service.amountDue(context, id, query.payDate) }, request.id);
    },

    settle: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const id = idOf(request);
      const body = settleBody.parse(request.body);
      const result = await service.settle(context, id, exact(body));
      return created(reply, request, result.replayed, { settlement: result.settlement, installment: result.installment });
    },

    reschedule: async (request: FastifyRequest) => {
      const context = await write(request);
      const id = idOf(request);
      const body = rescheduleBody.parse(request.body);
      return successResponse(await service.reschedule(context, id, body), request.id);
    },

    cancelInstallments: async (request: FastifyRequest) => {
      const context = await write(request);
      const body = cancelInstallmentsBody.parse(request.body);
      return successResponse(await service.cancelInstallments(context, body), request.id);
    },

    reverseSettlement: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const id = idOf(request);
      const body = reverseSettlementBody.parse(request.body);
      const result = await service.reverseSettlement(context, id, body);
      return created(reply, request, result.replayed, { settlement: result.settlement, installment: result.installment });
    },

    renegotiate: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const body = renegotiationBody.parse(request.body);
      const { replayed, charges, ...document } = await service.renegotiate(context, withoutUndefined(body) as RenegotiationInput);
      return created(reply, request, replayed, { document, charges });
    },

    transfer: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const body = transferBody.parse(request.body);
      const result = await service.transfer(context, body);
      return created(reply, request, result.replayed, { transfer: result.transfer, entries: result.entries });
    },

    reverseTransfer: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const id = idOf(request);
      const body = reverseTransferBody.parse(request.body);
      const result = await service.reverseTransfer(context, id, body);
      return created(reply, request, false, { transfer: result.transfer, entries: result.entries });
    },

    addAttachment: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const id = idOf(request);
      const file = parseAttachmentMultipart(request.body, request.headers['content-type']);
      const attachment = await service.addAttachment(context, id, file);
      return reply.status(201).send(successResponse({ attachment }, request.id));
    },

    getAttachment: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await read(request);
      const params = attachmentParams.parse(request.params ?? {});
      const { attachment, content } = await service.getAttachment(context, params.id, params.attachmentId);
      return reply
        .header('content-type', attachment.mime)
        .header('content-length', String(content.length))
        .header('content-disposition', contentDisposition(attachment.fileName))
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private, no-store')
        .send(content);
    },

    deleteAttachment: async (request: FastifyRequest) => {
      const context = await write(request);
      const params = attachmentParams.parse(request.params ?? {});
      return successResponse(await service.deleteAttachment(context, params.id, params.attachmentId), request.id);
    },

    suggestCategory: async (request: FastifyRequest) => {
      const context = await read(request);
      const query = suggestionQuery.parse(request.query ?? {});
      return successResponse({ suggestion: await service.suggestCategory(context, exact(query)) }, request.id);
    },
  };
}

/** `attachment; filename="..."` em ASCII seguro + `filename*` em UTF-8 (RFC 6266). */
export function contentDisposition(fileName: string): string {
  const ascii = fileName.normalize('NFD').replace(/[^\x20-\x7e]/gu, '').replace(/["\\]/gu, '').trim() || 'anexo';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/* ------------------------------------------------------------------------------------------------
 * multipart/form-data (RFC 7578) mínimo, sem dependência nova: um arquivo só, no campo `file`.
 * O corpo chega inteiro e com teto (bodyLimit da rota); aqui há teto de partes e de cabeçalho.
 * ---------------------------------------------------------------------------------------------- */

const MAX_PARTS = 3;
const MAX_HEADER_BYTES = 4096;
const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

const malformed = (message?: string) => new FinanceTitlesError('FINANCE_ATTACHMENT_MULTIPART_REQUIRED', message);

function boundaryOf(contentType: string | undefined): string {
  const match = contentType ? /boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/iu.exec(contentType) : null;
  const boundary = match?.[1] ?? match?.[2];
  if (!contentType || !/^multipart\/form-data/iu.test(contentType) || !boundary) throw malformed();
  return boundary;
}

function dispositionParam(header: string, name: string): string | null {
  const match = new RegExp(`;\\s*${name}="([^"]*)"|;\\s*${name}=([^;\\s]+)`, 'iu').exec(header);
  if (!match) return null;
  return match[1] ?? match[2] ?? null;
}

export function parseAttachmentMultipart(body: unknown, contentType: string | undefined): { fileName: string; content: Buffer } {
  if (!Buffer.isBuffer(body)) throw malformed();
  const delimiter = Buffer.from(`--${boundaryOf(contentType)}`);
  let file: { fileName: string; content: Buffer } | null = null;
  let at = body.indexOf(delimiter);
  if (at < 0) throw malformed();
  let parts = 0;
  for (;;) {
    at += delimiter.length;
    if (body.subarray(at, at + 2).toString('latin1') === '--') break;
    if (!body.subarray(at, at + 2).equals(CRLF)) throw malformed();
    at += 2;
    parts += 1;
    if (parts > MAX_PARTS) throw malformed();
    const headerEnd = body.indexOf(HEADER_END, at);
    if (headerEnd < 0 || headerEnd - at > MAX_HEADER_BYTES) throw malformed();
    const headers = body.subarray(at, headerEnd).toString('utf8').split('\r\n');
    const next = body.indexOf(Buffer.concat([CRLF, delimiter]), headerEnd + 4);
    if (next < 0) throw malformed();
    const disposition = headers.find((line) => /^content-disposition:/iu.test(line)) ?? '';
    const name = dispositionParam(disposition, 'name');
    const fileName = dispositionParam(disposition, 'filename');
    if (fileName !== null) {
      if (file !== null || name !== 'file') throw malformed('Envie um arquivo só, no campo file.');
      file = { fileName, content: Buffer.from(body.subarray(headerEnd + 4, next)) };
    } else if (name !== null) {
      throw malformed('Campo de formulário não reconhecido. Envie só o arquivo, no campo file.');
    }
    at = next + 2;
  }
  if (!file) throw malformed('Envie o arquivo no campo file.');
  return file;
}
