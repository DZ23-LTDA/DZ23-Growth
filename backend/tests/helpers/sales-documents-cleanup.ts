/*
 * F2-FIX3 (item 7, CI): limpeza dos documentos de venda de um inquilino de teste, sem impasse.
 *
 * Os gatilhos de guarda das vendas valem até para o dono (dz23_migrator), então a limpeza os desliga
 * só dentro da própria transação (`ALTER TABLE ... DISABLE TRIGGER USER`, que volta no mesmo COMMIT).
 * Esse ALTER pede trava exclusiva da tabela; várias suítes de integração rodam ao mesmo tempo no mesmo
 * banco, e esperar na fila dessa trava atrás de uma gravação (que por sua vez espera outra tabela já
 * travada aqui) dava impasse (40P01) e derrubava a suíte. Padrão da C8
 * (`sales-report.integration.test.ts`): trava as 3 tabelas SEM ESPERAR (`LOCK ... NOWAIT`); se alguma
 * estiver em uso, desfaz e tenta de novo com espera aleatória. Sem nunca ficar na fila de travas, a
 * limpeza não entra em impasse com a gravação nem com a limpeza das outras suítes.
 */
export interface CleanupClient {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

export interface SalesDocumentsCleanupOptions {
  /** Comandos extras na MESMA transação, depois de apagar os documentos (ex.: `sales_settings`). */
  extraStatements?: ReadonlyArray<readonly [string, unknown[]]>;
  /** Tentativas antes de desistir (padrão 200, ~20 s no pior caso). */
  maxAttempts?: number;
}

const RETRYABLE = new Set(['55P03', '40P01']);

export async function deleteSalesDocumentsOfTenant(client: CleanupClient, tenantId: string, options: SalesDocumentsCleanupOptions = {}): Promise<void> {
  const maxAttempts = options.maxAttempts ?? 200;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE public.sales_documents, public.sales_document_items, public.sales_document_installments IN ACCESS EXCLUSIVE MODE NOWAIT');
      await client.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER');
      await client.query('ALTER TABLE public.sales_document_installments DISABLE TRIGGER USER');
      await client.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
      for (const table of ['sales_document_events', 'sales_document_installments', 'sales_document_items']) {
        await client.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
      // Os convertidos (com origem) antes da origem.
      await client.query('DELETE FROM public.sales_documents WHERE tenant_id = $1 AND source_document_id IS NOT NULL', [tenantId]);
      await client.query('DELETE FROM public.sales_documents WHERE tenant_id = $1', [tenantId]);
      for (const [text, values] of options.extraStatements ?? []) await client.query(text, [...values]);
      await client.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER');
      await client.query('ALTER TABLE public.sales_document_installments ENABLE TRIGGER USER');
      await client.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
      await client.query('COMMIT');
      return;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      const code = (error as { code?: string }).code;
      if (!code || !RETRYABLE.has(code) || attempt >= maxAttempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 100)));
    }
  }
}
