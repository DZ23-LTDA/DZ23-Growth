-- SEG-13 (R-SEG-26): as trocas de dono de número que a equipe registrou, com o que é preciso para desfazer uma delas em até 30 dias. Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Nenhum dado existente muda.
--
-- public.inbox_number_changes: uma linha por troca (quem, quando, desde quando havia conversa, até quando dá para desfazer). `restore` guarda os
-- endereços e a situação de antes; ele é apagado ao desfazer, ao vencer o prazo e quando qualquer das linhas citadas em `row_ids` é apagada a pedido
-- do titular. Troca registrada antes desta migração não tem linha aqui e não pode ser desfeita.
--
-- Reversão manual: scripts/down/20261229000680_seg_troca_de_numero_desfeita.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_troca_de_numero_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_TROCA_DE_NUMERO_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_troca_de_numero_role$;

CREATE TABLE public.inbox_number_changes (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    conversation_id uuid NOT NULL,
    changed_by text NOT NULL,
    changed_at timestamp with time zone NOT NULL,
    period_from timestamp with time zone NOT NULL,
    undo_until timestamp with time zone NOT NULL,
    conversations integer NOT NULL,
    row_ids uuid[] NOT NULL,
    restore jsonb,
    undone_at timestamp with time zone,
    undone_by text,
    CONSTRAINT inbox_number_changes_pkey PRIMARY KEY (id),
    CONSTRAINT inbox_number_changes_conversation_fkey FOREIGN KEY (tenant_id, company_id, conversation_id)
      REFERENCES public.inbox_conversations(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT inbox_number_changes_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inbox_number_changes_actor_check CHECK (pg_catalog.char_length(changed_by) BETWEEN 1 AND 200 AND conversations >= 1),
    CONSTRAINT inbox_number_changes_restore_check CHECK (restore IS NULL OR (undone_at IS NULL AND pg_catalog.jsonb_typeof(restore) = 'object')),
    CONSTRAINT inbox_number_changes_undone_check CHECK ((undone_at IS NULL) = (undone_by IS NULL) AND (undone_by IS NULL OR pg_catalog.char_length(undone_by) BETWEEN 1 AND 200))
);
COMMENT ON TABLE public.inbox_number_changes IS 'SEG-13: número que mudou de dono; `restore` só existe enquanto dá para desfazer.';
CREATE INDEX inbox_number_changes_recent_idx ON public.inbox_number_changes USING btree (tenant_id, company_id, changed_at DESC);

ALTER TABLE public.inbox_number_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_number_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_number_changes_app_select ON public.inbox_number_changes FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_number_changes_app_insert ON public.inbox_number_changes FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_number_changes_app_update ON public.inbox_number_changes FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (undone_at IS NULL))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_number_changes_migrator ON public.inbox_number_changes TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.inbox_number_changes FROM PUBLIC;
REVOKE ALL ON TABLE public.inbox_number_changes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inbox_number_changes TO dz23_app;
GRANT UPDATE (restore, undone_at, undone_by) ON TABLE public.inbox_number_changes TO dz23_app;

-- Conferência final: a aplicação lê, grava e desfaz, mas não apaga; os outros papéis não entram.
DO $seg_troca_de_numero_check$
DECLARE
  runtime_role text;
  permission text;
BEGIN
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.inbox_number_changes', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.inbox_number_changes', 'INSERT')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.inbox_number_changes', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_SEG_TROCA_DE_NUMERO_APP_ACCESS';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH permission IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.inbox_number_changes', permission) THEN
        RAISE EXCEPTION 'DZ23_SEG_TROCA_DE_NUMERO_EXPOSED:%', runtime_role;
      END IF;
    END LOOP;
  END LOOP;
END
$seg_troca_de_numero_check$;

SET LOCAL search_path TO DEFAULT;
