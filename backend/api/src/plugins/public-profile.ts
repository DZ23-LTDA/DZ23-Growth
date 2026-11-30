import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { requireAuthentication } from '../security/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

const avatarSchema = z.string().max(700_000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u);
const updateSchema = z.object({
  displayName: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(40).optional(),
  avatarDataUrl: avatarSchema.nullable().optional(),
  locale: z.enum(['pt-BR', 'en-US', 'es-ES']),
  timezone: z.string().trim().min(1).max(80).regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+$/u),
}).strict();

export async function registerPublicProfileRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const rateLimit = { config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 30), timeWindow: config.get('RATE_LIMIT_WINDOW') } } };
  app.get('/api/profile', { schema: routeSchema('Consulta o perfil autenticado') }, async (request) => {
    const actor = requireAuthentication(request);
    const user = await app.users.getUserById(actor.id);
    if (!user) throw profileNotFound();
    return successResponse(view(user), request.id);
  });
  app.patch('/api/profile', { ...rateLimit, schema: { ...routeSchema('Atualiza o perfil autenticado'), body: updateBody } }, async (request) => {
    const actor = requireAuthentication(request);
    const body = updateSchema.parse(request.body);
    const user = await app.users.updateProfile({
      userId: actor.id,
      displayName: body.displayName,
      ...(body.phone ? { phone: body.phone } : {}),
      ...(body.avatarDataUrl !== undefined ? { avatarUrl: body.avatarDataUrl } : {}),
      locale: body.locale,
      timezone: body.timezone,
    });
    if (!user) throw profileNotFound();
    return successResponse(view(user), request.id);
  });
}

function view(user: NonNullable<Awaited<ReturnType<FastifyInstance['users']['getUserById']>>>) {
  return { name: user.profile.displayName ?? user.email, email: user.email, phone: user.profile.phone ?? '', role: null, avatarDataUrl: user.profile.avatarUrl ?? null, language: user.profile.locale ?? 'pt-BR', timezone: user.profile.timezone ?? 'America/Sao_Paulo', updatedAt: user.updatedAt };
}

function profileNotFound() { return Object.assign(new Error('Perfil não encontrado.'), { code: 'PROFILE_NOT_FOUND', statusCode: 404 }); }

const updateBody = { type: 'object', additionalProperties: false, required: ['displayName', 'locale', 'timezone'], properties: { displayName: { type: 'string', minLength: 2, maxLength: 120 }, phone: { type: 'string', maxLength: 40 }, avatarDataUrl: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 700000 }] }, locale: { type: 'string', enum: ['pt-BR', 'en-US', 'es-ES'] }, timezone: { type: 'string', minLength: 1, maxLength: 80 } } } as const;
const routeSchema = (summary: string) => ({ tags: ['profile'], summary, security: [{ bearerAuth: [] }], response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 401: { type: 'object', additionalProperties: true }, 404: { type: 'object', additionalProperties: true }, 422: { type: 'object', additionalProperties: true }, 429: { type: 'object', additionalProperties: true } } });
