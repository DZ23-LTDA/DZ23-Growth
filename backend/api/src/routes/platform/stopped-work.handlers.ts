import { z } from 'zod';

import { successResponse } from '../../core/responses.js';
import { requirePlatformActorId, requirePlatformAdmin } from './platform.handlers.js';
import { STOPPED_QUEUE_NAMES, StoppedWorkService } from './stopped-work.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { StoppedQueue, StoppedQueueSummary, StoppedRetry } from './stopped-work.service.js';

const queue = z.enum(STOPPED_QUEUE_NAMES);
const id = z.string().min(1).max(255);
const listQuerySchema = z.object({
  queue: queue.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

/** O que parou em cada fila, do mais antigo para o mais novo. `total` é da fila; `items`, da página. */
export async function handlePlatformStoppedWork(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<StoppedQueueSummary[]>> {
  requirePlatformAdmin(request);
  const query = listQuerySchema.parse(request.query);
  const queues = await service(app).list(requirePlatformActorId(request), {
    ...(query.queue ? { queue: query.queue } : {}), limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
  });
  return successResponse(queues, request.id, { page: query.page, pageSize: query.pageSize });
}

export async function handlePlatformStoppedWorkRetry(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<StoppedRetry>> {
  const params = z.object({ queue, id }).strict().parse(request.params);
  return retry(request, app, params.queue, params.id);
}

async function retry(request: FastifyRequest, app: FastifyInstance, from: StoppedQueue, item: string): Promise<SuccessResponse<StoppedRetry>> {
  requirePlatformAdmin(request);
  const platformActorId = requirePlatformActorId(request);
  const result = await service(app).retry(platformActorId, from, item);
  request.log.info({ event: 'platform_audit', action: 'stopped_work.retry', queue: from, itemId: item, status: result.status, platformActorId, requestId: request.id }, 'item parado repetido');
  return successResponse(result, request.id);
}

const service = (app: FastifyInstance) => new StoppedWorkService(app.database, app.billing.webhooks);
