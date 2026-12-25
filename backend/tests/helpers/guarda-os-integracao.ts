import type { Client } from 'pg';

/* FIX-GUARDA-19: apoio às integrações que expurgam a mídia da OS (o CI roda todas, uma por vez, no mesmo banco). */

/**
 * Só dentro de transação que será DESFEITA: devolve o caminho às referências já expurgadas por outra suíte (ou rodada anterior),
 * porque o down/ da 20261222000200 recusa com referência apagada.
 */
export async function forgetPurgedServiceOrderMedia(admin: Client): Promise<void> {
  await admin.query('ALTER TABLE public.service_order_attachments DISABLE TRIGGER USER');
  await admin.query("UPDATE public.service_order_attachments SET object_key = 'service-orders/sintetico/' || id::text, purged_at = NULL, purged_by = NULL WHERE purged_at IS NOT NULL");
  await admin.query('ALTER TABLE public.service_order_attachments ENABLE TRIGGER USER');
}

const SERVICE_ORDER_TABLES = ['service_order_requests', 'service_order_events', 'service_order_acceptances', 'service_order_attachments', 'service_order_checklist_answers',
  'service_order_checklist_templates', 'service_order_items', 'service_orders', 'service_order_settings', 'service_order_sequences'];

/** Apaga as OS SINTETICAS do inquilino do teste (os gatilhos de guarda saem só dentro desta transação). Erro sobe. */
export async function deleteServiceOrdersOfTenant(admin: Client, tenantId: string): Promise<void> {
  await admin.query('BEGIN');
  try {
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of SERVICE_ORDER_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    for (const table of SERVICE_ORDER_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    for (const table of SERVICE_ORDER_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}
