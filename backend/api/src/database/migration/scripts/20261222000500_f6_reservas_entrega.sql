-- F6-E1 (R-F6-21; REQ-F6-020, REQ-F6-046; ADR-0009 §2.9): RESERVA da entrega agendada. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Número dado pelo coordenador à E1 (20261222000500).
--
-- Por quê: o plano manda reservar a entrega ANTES de mandar o e-mail, mas report_deliveries (B1) é só-inserção e só guarda o
-- resultado (enviada | pulada | falhou | incerta). A reserva fica nesta tabela própria, gravada e confirmada antes de chamar o
-- provedor; o resultado é gravado depois em report_deliveries com o MESMO id. Reserva sem resultado depois do prazo (o processo
-- caiu no meio) vira "incerta" pela rotina e nunca é reenviada: a reserva continua lá e a chave única não deixa reservar de novo.
--
-- Só cria a tabela report_delivery_reservations (só-inserção):
--   1. única por (agendamento, versão autorizada, ocorrência, destinatário);
--   2. chaves compostas para o agendamento e a exportação da mesma empresa;
--   3. RLS ENABLE + FORCE pela empresa da transação; dz23_app só com SELECT e INSERT; nada para PUBLIC nem para outro papel;
--   4. UPDATE, DELETE e TRUNCATE recusados até para o dono (dz23_private.report_reject_mutation, da B1, search_path fixo).
-- Nenhuma função nova. Bloco final: falha fechada.
--
-- lock_timeout curto: tabela nova e vazia. Reversão manual: scripts/down/20261222000500_f6_reservas_entrega.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6e1_role$
DECLARE
  v_relation text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_relation IN ARRAY ARRAY['public.report_schedules', 'public.report_exports', 'public.report_deliveries'] LOOP
    IF pg_catalog.to_regclass(v_relation) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F6_RESERVAS_DEPENDENCY_MISSING:%', v_relation
        USING HINT = 'A migração 20261221000200_f6_relatorios.sql (F6-B1) precisa estar aplicada.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.report_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_DEPENDENCY_MISSING:%', 'dz23_private.report_reject_mutation()';
  END IF;
END
$f6e1_role$;

CREATE TABLE public.report_delivery_reservations (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    schedule_id uuid NOT NULL,
    schedule_version integer NOT NULL,
    occurrence_key text NOT NULL,
    recipient_user_id text NOT NULL,
    export_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT report_delivery_reservations_pkey PRIMARY KEY (id),
    CONSTRAINT report_delivery_reservations_once_key UNIQUE (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id),
    CONSTRAINT report_delivery_reservations_schedule_fkey FOREIGN KEY (tenant_id, company_id, schedule_id)
      REFERENCES public.report_schedules (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_delivery_reservations_export_fkey FOREIGN KEY (tenant_id, company_id, export_id)
      REFERENCES public.report_exports (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_delivery_reservations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_delivery_reservations_version_check CHECK (schedule_version >= 1),
    CONSTRAINT report_delivery_reservations_occurrence_check CHECK (occurrence_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$'::text),
    CONSTRAINT report_delivery_reservations_recipient_check CHECK (pg_catalog.btrim(recipient_user_id) <> ''::text AND pg_catalog.char_length(recipient_user_id) <= 200),
    CONSTRAINT report_delivery_reservations_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.report_delivery_reservations IS 'F6-E1 (R-F6-21): reserva da entrega agendada, só inserção, confirmada antes de chamar o provedor de e-mail. O resultado vai para report_deliveries com o mesmo id; reserva sem resultado vira incerta e nunca é reenviada. ADR-0009 §2.9.';

CREATE INDEX idx_report_delivery_reservations_created ON public.report_delivery_reservations USING btree (tenant_id, company_id, created_at, id);

CREATE TRIGGER trg_report_delivery_reservations_append_only BEFORE UPDATE OR DELETE ON public.report_delivery_reservations
  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_delivery_reservations_no_truncate BEFORE TRUNCATE ON public.report_delivery_reservations
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.report_reject_mutation();

ALTER TABLE public.report_delivery_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_delivery_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY report_delivery_reservations_app_select ON public.report_delivery_reservations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_delivery_reservations_app_insert ON public.report_delivery_reservations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_delivery_reservations_migrator ON public.report_delivery_reservations TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes de dar o mínimo.
REVOKE ALL ON TABLE public.report_delivery_reservations FROM PUBLIC;
REVOKE ALL ON TABLE public.report_delivery_reservations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.report_delivery_reservations TO dz23_app;

DO $f6e1_check$
DECLARE
  v_table pg_catalog.regclass := 'public.report_delivery_reservations'::pg_catalog.regclass;
  v_policies text[] := ARRAY['report_delivery_reservations_app_select', 'report_delivery_reservations_app_insert', 'report_delivery_reservations_migrator'];
  v_role text;
  v_privilege text;
  v_trigger text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_CHECK:%', 'RLS ENABLE + FORCE';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table) <> 3
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table AND polname = ANY (v_policies)) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_CHECK:%', 'políticas';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF (pg_catalog.has_table_privilege(v_role, v_table, v_privilege)
          OR (v_privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)))
         IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege IN ('SELECT', 'INSERT')) THEN
        RAISE EXCEPTION 'DZ23_F6_RESERVAS_CHECK:%', pg_catalog.format('privilégio %s de %s', v_privilege, v_role);
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c, pg_catalog.aclexplode(c.relacl) AS acl WHERE c.oid = v_table AND acl.grantee = 0) THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_CHECK:%', 'privilégio para PUBLIC';
  END IF;
  FOREACH v_trigger IN ARRAY ARRAY['trg_report_delivery_reservations_append_only', 'trg_report_delivery_reservations_no_truncate'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = v_table AND t.tgname = v_trigger AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                      AND t.tgfoid = 'dz23_private.report_reject_mutation()'::pg_catalog.regprocedure) THEN
      RAISE EXCEPTION 'DZ23_F6_RESERVAS_CHECK:%', v_trigger;
    END IF;
  END LOOP;
END
$f6e1_check$;

SET LOCAL search_path TO DEFAULT;
