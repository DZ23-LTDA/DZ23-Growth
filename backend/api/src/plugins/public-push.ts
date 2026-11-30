import { and, eq } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import webpush from 'web-push';
import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  userId: text('user_id').notNull(),
  endpoint: text('endpoint').notNull(),
  p256dh: text('p256dh').notNull(),
  authSecret: text('auth_secret').notNull(),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_push_subscriptions_scope_user_endpoint').on(table.tenantId, table.companyId, table.userId, table.endpoint),
  index('idx_push_subscriptions_scope_user').on(table.tenantId, table.companyId, table.userId),
]);

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(4096),
  keys: z.object({
    p256dh: z.string().min(16).max(1024),
    auth: z.string().min(8).max(1024),
  }),
});

// F0-E1 (DEC-54): o registro de token de push do app de celular (rota PUT/DELETE em /api/mobile)
// saiu com o app; aqui fica só o push do navegador.
export async function registerPublicPushRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  app.get('/api/push/config', async (request) => {
    requireAuthentication(request);
    return successResponse({ publicKey: config.get('VAPID_PUBLIC_KEY') ?? null }, request.id);
  });

  app.post('/api/push/subscriptions', async (request) => {
    const scope = requirePushScope(request);
    const body = subscriptionSchema.parse(request.body);
    const now = new Date();
    await app.database.withTenantScope(scope, (transaction) => transaction.insert(pushSubscriptions).values({
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      userId: scope.userId,
      endpoint: body.endpoint,
      p256dh: body.keys.p256dh,
      authSecret: body.keys.auth,
      userAgent: request.headers['user-agent'] ?? null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [pushSubscriptions.tenantId, pushSubscriptions.companyId, pushSubscriptions.userId, pushSubscriptions.endpoint],
      set: {
        p256dh: body.keys.p256dh,
        authSecret: body.keys.auth,
        userAgent: request.headers['user-agent'] ?? null,
        updatedAt: now,
      },
    }));
    return successResponse({ subscribed: true }, request.id);
  });

  app.delete('/api/push/subscriptions', async (request) => {
    const scope = requirePushScope(request);
    const body = z.object({ endpoint: z.string().url().max(4096) }).parse(request.body);
    await app.database.withTenantScope(scope, (transaction) => transaction.delete(pushSubscriptions).where(and(
      eq(pushSubscriptions.tenantId, scope.tenantId),
      eq(pushSubscriptions.companyId, scope.companyId),
      eq(pushSubscriptions.userId, scope.userId),
      eq(pushSubscriptions.endpoint, body.endpoint),
    )));
    return successResponse({ subscribed: false }, request.id);
  });

  app.post('/api/push/test', async (request) => {
    const scope = requirePushScope(request);
    const vapidSubject = config.get('VAPID_SUBJECT');
    const publicKey = config.get('VAPID_PUBLIC_KEY');
    const privateKey = config.get('VAPID_PRIVATE_KEY');
    if (!vapidSubject || !publicKey || !privateKey) {
      throw Object.assign(new Error('Web Push is not configured.'), {
        code: 'PUSH_NOT_CONFIGURED',
        statusCode: 503,
      });
    }
    webpush.setVapidDetails(vapidSubject, publicKey, privateKey);
    const rows = await app.database.withTenantScope(scope, (transaction) => transaction.select().from(pushSubscriptions).where(and(
      eq(pushSubscriptions.tenantId, scope.tenantId),
      eq(pushSubscriptions.companyId, scope.companyId),
      eq(pushSubscriptions.userId, scope.userId),
    )));
    let sent = 0;
    for (const row of rows) {
      try {
        await webpush.sendNotification({
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.authSecret },
        }, JSON.stringify({
          title: 'DZ23',
          body: 'Notificações ativadas com sucesso.',
          url: '/dashboard',
        }), { TTL: 60 });
        sent += 1;
      } catch (error) {
        const statusCode = typeof error === 'object' && error && 'statusCode' in error
          ? Number(error.statusCode)
          : 0;
        if (statusCode === 404 || statusCode === 410) {
          await app.database.withTenantScope(scope, (transaction) => transaction.delete(pushSubscriptions).where(and(
            eq(pushSubscriptions.id, row.id),
            eq(pushSubscriptions.tenantId, scope.tenantId),
            eq(pushSubscriptions.companyId, scope.companyId),
            eq(pushSubscriptions.userId, scope.userId),
          )));
        } else {
          request.log.warn({ event: 'push_test_failed', subscriptionId: row.id, statusCode });
        }
      }
    }
    if (sent === 0) {
      throw Object.assign(new Error('No active device accepted the test notification.'), {
        code: 'PUSH_TEST_NOT_DELIVERED',
        statusCode: 502,
      });
    }
    return successResponse({ sent }, request.id);
  });
}

function requirePushScope(request: FastifyRequest) {
  const actor = requireAuthentication(request);
  const membership = request.membershipContext;
  const companyId = membership?.companyId
    ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
  if (!membership || !companyId || !membership.allowedCompanyIds.includes(companyId)) {
    throw Object.assign(new Error('Company context is required.'), {
      code: 'PUSH_COMPANY_CONTEXT_REQUIRED',
      statusCode: 403,
    });
  }
  requirePermission(request, 'workspace:data:read', {
    tenantId: membership.tenantId,
    companyId,
    scope: 'company',
  });
  return { tenantId: membership.tenantId, companyId, userId: actor.id };
}
