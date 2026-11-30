import swagger from '@fastify/swagger';

import { enrichOpenApiDocument, enrichOpenApiRouteSchema } from './openapi-metadata.js';

import type { OpenApiDocument } from './openapi-metadata.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

export async function registerSwagger(app: FastifyInstance, config: ConfigService): Promise<void> {
  const env = config.env;

  await app.register(swagger, {
    transform: ({ schema, url, route }) => ({
      schema: enrichOpenApiRouteSchema(
        schema as Record<string, unknown> | undefined,
        url,
        route.method,
      ),
      url,
    }),
    transformObject: (documentObject) => {
      if (!('openapiObject' in documentObject)) return documentObject.swaggerObject;
      return enrichOpenApiDocument(
        documentObject.openapiObject as unknown as OpenApiDocument,
      ) as typeof documentObject.openapiObject;
    },
    openapi: {
      info: {
        title: 'DZ23 Backend API',
        description: 'Foundation API for the DZ23 Growth Command Center.',
        version: env.SERVICE_VERSION,
      },
      servers: [
        {
          url: env.API_PUBLIC_URL,
          description: 'Configured public API origin',
        },
      ],
      tags: [
        { name: 'auth', description: 'Authentication, sessions and user context' },
        { name: 'users', description: 'User context and future user resources' },
        { name: 'companies', description: 'Company context and future company resources' },
        { name: 'billing', description: 'Billing, subscriptions, checkout and payment provider webhook contracts' },
        { name: 'membership', description: 'Tenant and company membership contracts' },
        { name: 'tenant', description: 'Tenant context and isolation contracts' },
        { name: 'workspace', description: 'Workspace-level frontend integration contracts' },
        { name: 'notifications', description: 'Future notification contracts' },
        { name: 'contracts', description: 'Future business contract document contracts' },
        { name: 'storage', description: 'Storage and file management contracts' },
        { name: 'ai', description: 'AI memory and retrieval contracts' },
        { name: 'sofia', description: 'Sofia assistant contracts' },
        { name: 'whatsapp', description: 'Company-scoped WhatsApp provider lifecycle' },
        { name: 'system', description: 'System health and metadata' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
        schemas: {
          ApiSuccessEnvelope: {
            type: 'object',
            required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: { type: 'object', nullable: true },
              error: { nullable: true },
              meta: { type: 'object' },
              requestId: { type: 'string' },
              timestamp: { type: 'string', format: 'date-time' },
            },
          },
          ApiErrorEnvelope: {
            type: 'object',
            required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
            properties: {
              success: { type: 'boolean', enum: [false] },
              data: { nullable: true },
              error: {
                type: 'object',
                required: ['code', 'message', 'details'],
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                  details: { type: 'object' },
                },
              },
              meta: { type: 'object' },
              requestId: { type: 'string' },
              timestamp: { type: 'string', format: 'date-time' },
            },
          },
          PaginationMeta: {
            type: 'object',
            required: ['page', 'pageSize', 'totalItems', 'totalPages', 'hasNextPage', 'hasPreviousPage'],
            properties: {
              page: { type: 'integer', minimum: 1 },
              pageSize: { type: 'integer', minimum: 1, maximum: 100 },
              totalItems: { type: 'integer', minimum: 0 },
              totalPages: { type: 'integer', minimum: 0 },
              hasNextPage: { type: 'boolean' },
              hasPreviousPage: { type: 'boolean' },
            },
          },
        },
      },
    },
  });
}
