-- F0-D6c (auditorias Codex e Qwen da D6b, ALTO): cota de armazenamento por reserva.
-- Migração para a frente sobre a 20261128140000; roda na transação do motor.
--
-- Antes, o pedido de upload somava bytes num contador de usage_counters que nunca
-- devolvia nada: upload abandonado, falha e arquivo excluído prendiam cota para sempre.
-- Agora cada arquivo tem uma linha aqui, chave única por empresa (asset:<id>,
-- document:<sessão>):
--   * reserved  — pedido de upload; conta até expires_at (URL assinada + folga). Depois
--                 disso não conta mais: upload que não termina devolve sozinho;
--   * confirmed — upload concluído; conta até ser devolvido;
--   * released  — falha ou exclusão; não conta.
-- O uso da empresa é a soma de size_kib das linhas que contam; nunca fica negativo. A
-- aplicação serializa reserva e confirmação da mesma empresa com pg_advisory_xact_lock.
--
-- O contador antigo (usage_counters, feature_key 'usage.storage_kib') deixa de ser lido;
-- as linhas dele ficam como estão (nada é apagado por esta migração).

SET LOCAL lock_timeout = 0;
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $storage_quota_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_STORAGE_QUOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$storage_quota_role$;

CREATE TABLE public.storage_quota_reservations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    resource_key text NOT NULL,
    size_kib integer NOT NULL,
    status text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    released_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT storage_quota_reservations_pkey PRIMARY KEY (id),
    CONSTRAINT storage_quota_reservations_size_check CHECK (size_kib > 0),
    CONSTRAINT storage_quota_reservations_status_check CHECK (status IN ('reserved', 'confirmed', 'released')),
    CONSTRAINT storage_quota_reservations_resource_key_check CHECK (pg_catalog.char_length(resource_key) BETWEEN 1 AND 200),
    CONSTRAINT storage_quota_reservations_released_shape CHECK ((status = 'released') = (released_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_storage_quota_reservations_resource
  ON public.storage_quota_reservations USING btree (tenant_id, company_id, resource_key);
CREATE INDEX idx_storage_quota_reservations_usage
  ON public.storage_quota_reservations USING btree (tenant_id, company_id, status, expires_at);

-- RLS por empresa, igual a usage_counters (C4).
ALTER TABLE public.storage_quota_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_quota_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY storage_quota_reservations_app_scope ON public.storage_quota_reservations TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY storage_quota_reservations_migrator ON public.storage_quota_reservations TO dz23_migrator
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.storage_quota_reservations FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.storage_quota_reservations TO dz23_app;

SET LOCAL search_path TO DEFAULT;
