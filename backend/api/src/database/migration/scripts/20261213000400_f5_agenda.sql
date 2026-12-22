-- F5-E2 (REQ-F5-084, 085, 036): agenda tipada — agendamentos, expediente e folga do profissional, e conflito de horário
-- recusado PELO BANCO. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (4 tabelas,
-- 3 funções SECURITY INVOKER, gatilhos, índices e políticas); não altera tabela existente nem apaga dado. O recurso JSON
-- antigo (workspace_records, recurso calendar, com a exclusão ex_workspace_calendar_professional_time) NÃO é tocado: o
-- caminho antigo continua valendo até a L1.
--
--   1. public.appointments — o agendamento: profissional (identificador da pessoa), cliente (FK composta para parties),
--      ordem de serviço (FK composta para service_orders; a E3 grava ao agendar a OS), unidade (FK composta), início e fim
--      (timestamptz, instante em UTC — ADR-0002), estado, tipo, título, observações, marca "fora do expediente", versão
--      otimista e legacy_record_id (o registro do JSON antigo de onde veio, único por empresa). A MESMA exclusão do JSON
--      antigo: appointments_professional_no_overlap EXCLUDE USING gist (empresa + profissional + tstzrange [início, fim))
--      só para agendado/confirmado — encostar (fim = início) não conflita; cancelado, concluído e falta não ocupam.
--      Gatilho dz23_private.f5_appointment_guard: transições (lista v_allowed = APPOINTMENT_STATUS_TRANSITIONS do
--      TypeScript), versão + 1 em toda mudança, chaves imutáveis, final não muda nem remarca, nunca DELETE.
--      Correção O8 (P-E6-b, corrigida no lugar, J-4): crm_opportunity_id (FK composta para crm_opportunities, F2-funil) —
--      a oportunidade criada a partir do agendamento; gravada uma vez (também em estado final), não muda nem some.
--   2. public.professional_working_hours — expediente: dia da semana (0 = domingo), início e fim em minutos do dia (hora
--      local) e o fuso IANA do estabelecimento (CHECK dz23_private.is_business_time_zone, F3-FUSO). Sem sobreposição no
--      mesmo dia (exclusão) e um só fuso por profissional (exclusão com <>). Turno que vira o dia = dois intervalos.
--   3. public.professional_time_off — folgas (instantes), que contam como fora do expediente.
--   4. public.appointment_requests — chaves de repetição (idempotencyKey, só o hash), só-inserção.
--   5. dz23_private.f5_appointments_backfill_legacy() — converte os registros vivos do JSON antigo (recurso calendar) em
--      agendamentos (legacy_record_id), devolvendo o relatório linha a linha (convertido, já convertido ou não convertido
--      com o motivo). Idempotente; só o dono (dz23_migrator) executa. ESTA migração não a chama: a cópia feita agora
--      ficaria velha enquanto a tela antiga continua gravando no JSON (E6/L1 vêm depois); a L1 chama a função logo antes
--      de recusar escrita no recurso antigo.
--
-- RLS ENABLE + FORCE em todas, políticas por dz23.tenant_id/dz23.company_id; REVOKE ALL e GRANT mínimo ao dz23_app (sem
-- DELETE em agendamento). Bloco final: falha fechada se faltar ou sobrar algo.
-- lock_timeout curto: só cria objetos novos (as FKs pedem SHARE ROW EXCLUSIVE em parties, service_orders e
-- business_units — com fila, falha rápido). Reversão manual: scripts/down/20261213000400_f5_agenda.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5e2_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.parties', 'public.business_units', 'public.service_orders', 'public.workspace_records', 'public.crm_opportunities'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 (pessoas e funil, 20261202001300) e a 20261213000350 (ordens de serviço da F5-E1) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_DEPENDENCY_MISSING:%', 'btree_gist';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.is_business_time_zone(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_DEPENDENCY_MISSING:%', 'dz23_private.is_business_time_zone (20261203001799)';
  END IF;
END
$f5e2_role$;

-- 1. Tabelas ---------------------------------------------------------------------------------------------------------

CREATE TABLE public.appointments (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    professional_member_id text NOT NULL,
    customer_party_id uuid,
    service_order_id uuid,
    business_unit_id uuid,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    status text DEFAULT 'agendado' NOT NULL,
    type text DEFAULT 'outro' NOT NULL,
    title text NOT NULL,
    notes text,
    outside_working_hours boolean DEFAULT false NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    legacy_record_id uuid,
    crm_opportunity_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT appointments_pkey PRIMARY KEY (id),
    CONSTRAINT appointments_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT appointments_customer_fkey FOREIGN KEY (tenant_id, company_id, customer_party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT appointments_crm_opportunity_fkey FOREIGN KEY (tenant_id, company_id, crm_opportunity_id) REFERENCES public.crm_opportunities (tenant_id, company_id, id),
    CONSTRAINT appointments_service_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT appointments_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units (tenant_id, company_id, id),
    CONSTRAINT appointments_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT appointments_professional_check CHECK ((pg_catalog.char_length(professional_member_id) BETWEEN 1 AND 200) AND (professional_member_id !~ '\s'::text)),
    CONSTRAINT appointments_period_check CHECK ((ends_at > starts_at) AND ((ends_at - starts_at) <= '24:00:00'::interval)),
    CONSTRAINT appointments_status_check CHECK (status = ANY (ARRAY['agendado'::text, 'confirmado'::text, 'concluido'::text, 'cancelado'::text, 'faltou'::text])),
    CONSTRAINT appointments_type_check CHECK (type = ANY (ARRAY['reuniao'::text, 'demo'::text, 'ligacao'::text, 'visita'::text, 'servico'::text, 'outro'::text])),
    CONSTRAINT appointments_text_check CHECK ((pg_catalog.char_length(title) BETWEEN 1 AND 200) AND ((notes IS NULL) OR (pg_catalog.char_length(notes) BETWEEN 1 AND 5000))),
    CONSTRAINT appointments_version_check CHECK (version >= 1),
    CONSTRAINT appointments_actor_check CHECK ((pg_catalog.char_length(created_by) BETWEEN 1 AND 200) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    -- O mesmo desenho de ex_workspace_calendar_professional_time (baseline): o banco recusa (23P01) dois agendamentos
    -- ativos do mesmo profissional que se sobrepõem, inclusive gravados ao mesmo tempo por duas conexões.
    CONSTRAINT appointments_professional_no_overlap EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, professional_member_id WITH =,
      pg_catalog.tstzrange(starts_at, ends_at, '[)'::text) WITH &&)
      WHERE ((status = ANY (ARRAY['agendado'::text, 'confirmado'::text])))
);

COMMENT ON TABLE public.appointments IS
  'F5-E2: agendamento tipado. Conflito de horário do profissional recusado pela exclusão appointments_professional_no_overlap ([início, fim), só agendado/confirmado); estado e versão guardados por f5_appointment_guard.';
COMMENT ON COLUMN public.appointments.starts_at IS 'F5-E2: instante de início (UTC, ADR-0002). O dia de negócio é o do fuso do expediente do profissional.';
COMMENT ON COLUMN public.appointments.service_order_id IS 'F5-E2: OS do agendamento (FK composta). A E3 grava ao agendar a OS (scheduleServiceOrder).';
COMMENT ON COLUMN public.appointments.legacy_record_id IS 'F5-E2: registro do JSON antigo (workspace_records, recurso calendar) convertido por dz23_private.f5_appointments_backfill_legacy (L1).';
COMMENT ON COLUMN public.appointments.crm_opportunity_id IS
  'Correção O8 (P-E6-b): oportunidade do funil criada a partir do agendamento (FK composta). Gravada uma vez (POST /api/appointments/:id/opportunity); não muda nem some (f5_appointment_guard).';

CREATE INDEX appointments_period_idx ON public.appointments USING btree (tenant_id, company_id, starts_at, professional_member_id, id);
CREATE INDEX appointments_professional_idx ON public.appointments USING btree (tenant_id, company_id, professional_member_id, starts_at, id);
CREATE INDEX appointments_service_order_idx ON public.appointments USING btree (tenant_id, company_id, service_order_id) WHERE (service_order_id IS NOT NULL);
CREATE UNIQUE INDEX appointments_legacy_record_key ON public.appointments USING btree (tenant_id, company_id, legacy_record_id)
  WHERE (legacy_record_id IS NOT NULL);
CREATE INDEX appointments_crm_opportunity_idx ON public.appointments USING btree (tenant_id, company_id, crm_opportunity_id)
  WHERE (crm_opportunity_id IS NOT NULL);

CREATE TABLE public.professional_working_hours (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    professional_member_id text NOT NULL,
    weekday smallint NOT NULL,
    start_minute integer NOT NULL,
    end_minute integer NOT NULL,
    time_zone text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT professional_working_hours_pkey PRIMARY KEY (id),
    CONSTRAINT professional_working_hours_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT professional_working_hours_professional_check CHECK ((pg_catalog.char_length(professional_member_id) BETWEEN 1 AND 200) AND (professional_member_id !~ '\s'::text)),
    CONSTRAINT professional_working_hours_weekday_check CHECK (weekday BETWEEN 0 AND 6),
    CONSTRAINT professional_working_hours_minutes_check CHECK ((start_minute >= 0) AND (end_minute <= 1440) AND (start_minute < end_minute)),
    CONSTRAINT professional_working_hours_time_zone_check CHECK (dz23_private.is_business_time_zone(time_zone)),
    CONSTRAINT professional_working_hours_actor_check CHECK ((pg_catalog.char_length(created_by) BETWEEN 1 AND 200) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    CONSTRAINT professional_working_hours_no_overlap EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, professional_member_id WITH =, weekday WITH =,
      pg_catalog.int4range(start_minute, end_minute, '[)'::text) WITH &&),
    CONSTRAINT professional_working_hours_one_time_zone EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, professional_member_id WITH =, time_zone WITH <>)
);

COMMENT ON TABLE public.professional_working_hours IS
  'F5-E2: expediente do profissional — dia da semana (0 = domingo), minutos do dia (hora local, fim exclusivo, até 1440) e o fuso IANA do estabelecimento (um só por profissional).';

CREATE TABLE public.professional_time_off (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    professional_member_id text NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT professional_time_off_pkey PRIMARY KEY (id),
    CONSTRAINT professional_time_off_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT professional_time_off_professional_check CHECK ((pg_catalog.char_length(professional_member_id) BETWEEN 1 AND 200) AND (professional_member_id !~ '\s'::text)),
    CONSTRAINT professional_time_off_period_check CHECK ((ends_at > starts_at) AND ((ends_at - starts_at) <= '62 days'::interval)),
    CONSTRAINT professional_time_off_reason_check CHECK ((reason IS NULL) OR (pg_catalog.char_length(reason) BETWEEN 1 AND 500)),
    CONSTRAINT professional_time_off_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);

CREATE INDEX professional_time_off_professional_idx ON public.professional_time_off USING btree (tenant_id, company_id, professional_member_id, starts_at, id);

CREATE TABLE public.appointment_requests (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    key_hash text NOT NULL,
    operation text NOT NULL,
    fingerprint text NOT NULL,
    appointment_id uuid,
    -- FIX-F5-O2: a folga também aceita idempotencyKey. Só o id (sem FK): a folga pode ser removida e a chave continua
    -- usada (reenviar depois de remover não recria a folga).
    time_off_id uuid,
    actor_id text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT appointment_requests_pkey PRIMARY KEY (id),
    CONSTRAINT appointment_requests_key_key UNIQUE (tenant_id, company_id, key_hash),
    CONSTRAINT appointment_requests_appointment_fkey FOREIGN KEY (tenant_id, company_id, appointment_id) REFERENCES public.appointments (tenant_id, company_id, id),
    -- Correção O8 (P-E6-b): `opportunity` = vínculo com a oportunidade do funil (alvo: o agendamento).
    CONSTRAINT appointment_requests_operation_check CHECK (operation = ANY (ARRAY['create'::text, 'reschedule'::text, 'status'::text, 'time_off'::text, 'opportunity'::text])),
    CONSTRAINT appointment_requests_target_check CHECK (CASE WHEN operation = 'time_off'
      THEN (time_off_id IS NOT NULL AND appointment_id IS NULL) ELSE (appointment_id IS NOT NULL AND time_off_id IS NULL) END),
    CONSTRAINT appointment_requests_hash_check CHECK ((key_hash ~ '^[0-9a-f]{64}$'::text) AND (fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT appointment_requests_actor_check CHECK (pg_catalog.char_length(actor_id) BETWEEN 1 AND 200)
);

CREATE INDEX appointment_requests_appointment_idx ON public.appointment_requests USING btree (tenant_id, company_id, appointment_id);

-- 2. Funções (SECURITY INVOKER: leem e gravam com o papel de quem chama; o app enxerga só a empresa dele pela RLS) ------

CREATE FUNCTION dz23_private.f5_appointment_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'APPOINTMENT_APPEND_ONLY:%', TG_TABLE_NAME USING ERRCODE = '42501', HINT = 'DZ23_APPOINTMENT_APPEND_ONLY',
    DETAIL = 'As chaves de repetição da agenda são só-inserção.';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_appointment_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_appointment_reject_mutation() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_appointment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_allowed constant text[] := ARRAY['agendado>confirmado', 'agendado>concluido', 'agendado>cancelado', 'agendado>faltou', 'confirmado>concluido', 'confirmado>cancelado', 'confirmado>faltou'];
  v_blocking constant text[] := ARRAY['agendado', 'confirmado'];
  v_link_only boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'APPOINTMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_APPOINTMENT_IMMUTABLE',
      DETAIL = 'O agendamento não é apagado; cancele.';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.legacy_record_id IS DISTINCT FROM OLD.legacy_record_id THEN
    RAISE EXCEPTION 'APPOINTMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_APPOINTMENT_IMMUTABLE',
      DETAIL = 'Empresa, quem criou, quando e a origem no sistema anterior não mudam.';
  END IF;
  -- Correção O8 (P-E6-b): o vínculo com a oportunidade do funil é gravado uma vez e não muda nem some.
  IF OLD.crm_opportunity_id IS NOT NULL AND NEW.crm_opportunity_id IS DISTINCT FROM OLD.crm_opportunity_id THEN
    RAISE EXCEPTION 'APPOINTMENT_OPPORTUNITY_LINKED' USING ERRCODE = '23514', HINT = 'DZ23_APPOINTMENT_OPPORTUNITY_LINKED',
      DETAIL = 'O agendamento já está ligado a uma oportunidade; o vínculo não muda.';
  END IF;
  -- Só o vínculo (e a versão/autoria) mudando: vale também para o agendamento em estado final (a visita feita vira oportunidade).
  v_link_only := NEW.crm_opportunity_id IS DISTINCT FROM OLD.crm_opportunity_id
    AND (NEW.professional_member_id, NEW.customer_party_id, NEW.service_order_id, NEW.business_unit_id, NEW.starts_at, NEW.ends_at, NEW.status,
         NEW.type, NEW.title, NEW.notes, NEW.outside_working_hours)
        IS NOT DISTINCT FROM
        (OLD.professional_member_id, OLD.customer_party_id, OLD.service_order_id, OLD.business_unit_id, OLD.starts_at, OLD.ends_at, OLD.status,
         OLD.type, OLD.title, OLD.notes, OLD.outside_working_hours);
  IF NOT (OLD.status = ANY (v_blocking)) AND NOT v_link_only THEN
    IF NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.ends_at IS DISTINCT FROM OLD.ends_at THEN
      RAISE EXCEPTION 'APPOINTMENT_NOT_RESCHEDULABLE' USING ERRCODE = '23514', HINT = 'DZ23_APPOINTMENT_NOT_RESCHEDULABLE',
        DETAIL = pg_catalog.format('O agendamento está %s e não pode ser remarcado.', OLD.status);
    END IF;
    RAISE EXCEPTION 'APPOINTMENT_INVALID_STATUS_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION',
      DETAIL = pg_catalog.format('O agendamento está %s (estado final).', OLD.status);
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'APPOINTMENT_VERSION_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_APPOINTMENT_VERSION_REQUIRED',
      DETAIL = 'Toda mudança do agendamento sobe a versão em 1 (versão otimista).';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT ((OLD.status || '>' || NEW.status) = ANY (v_allowed)) THEN
    RAISE EXCEPTION 'APPOINTMENT_INVALID_STATUS_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION',
      DETAIL = pg_catalog.format('O agendamento não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_appointment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_appointment_guard() FROM PUBLIC;

-- Converte o JSON antigo (recurso calendar, registros vivos) em agendamentos. Idempotente: o que já tem legacy_record_id
-- volta como 'ja_convertido'. Cada registro grava num sub-bloco: conflito de horário com agendamento já criado pelo
-- caminho novo, ou dado fora das regras, vira 'nao_convertido' com o motivo (a função não para no primeiro problema).
-- Instante: o mesmo do JSON antigo (startEpochMs/endEpochMs, que a exclusão antiga usava); sem eles, startAt com fuso
-- escrito + durationMin. Profissional: só pessoa ativa da empresa (a regra da API nova); senão 'profissional_sem_vinculo'
-- (ex.: 'exemplo-profissional' dos dados de demonstração). Nada no JSON antigo é alterado.
CREATE FUNCTION dz23_private.f5_appointments_backfill_legacy()
    RETURNS TABLE(legacy_tenant_id text, legacy_company_id text, legacy_record_id uuid, appointment_id uuid, outcome text, reason text)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $backfill$
#variable_conflict use_column
DECLARE
  v_record record;
  v_existing uuid;
  v_professional text;
  v_start timestamp with time zone;
  v_end timestamp with time zone;
  v_duration integer;
  v_status text;
  v_type text;
  v_title text;
  v_notes text;
  v_customer uuid;
  v_unit uuid;
  v_actor text;
  v_new uuid;
  v_reason text;
BEGIN
  FOR v_record IN
    SELECT w.id, w.tenant_id, w.company_id, w.data, w.created_by, w.created_at, w.updated_at
      FROM public.workspace_records AS w
     WHERE w.resource = 'calendar' AND w.deleted_at IS NULL
     ORDER BY w.tenant_id, w.company_id, w.created_at, w.id
  LOOP
    v_reason := NULL;
    v_new := NULL;
    SELECT a.id INTO v_existing FROM public.appointments AS a
     WHERE a.tenant_id = v_record.tenant_id AND a.company_id = v_record.company_id AND a.legacy_record_id = v_record.id;
    IF v_existing IS NOT NULL THEN
      legacy_tenant_id := v_record.tenant_id; legacy_company_id := v_record.company_id; legacy_record_id := v_record.id;
      appointment_id := v_existing; outcome := 'ja_convertido'; reason := NULL;
      RETURN NEXT;
      CONTINUE;
    END IF;

    v_professional := pg_catalog.btrim(v_record.data ->> 'professionalId');
    v_status := v_record.data ->> 'status';
    v_start := NULL;
    v_end := NULL;
    BEGIN
      IF (v_record.data ->> 'startEpochMs') ~ '^[0-9]{1,15}$' THEN
        v_start := pg_catalog.to_timestamp(((v_record.data ->> 'startEpochMs')::numeric) / 1000);
      ELSIF (v_record.data ->> 'startAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$' THEN
        v_start := (v_record.data ->> 'startAt')::timestamp with time zone;
      END IF;
      IF v_start IS NOT NULL AND (v_record.data ->> 'endEpochMs') ~ '^[0-9]{1,15}$' THEN
        v_end := pg_catalog.to_timestamp(((v_record.data ->> 'endEpochMs')::numeric) / 1000);
      ELSIF v_start IS NOT NULL AND (v_record.data ->> 'durationMin') ~ '^[0-9]{1,4}$' THEN
        v_duration := (v_record.data ->> 'durationMin')::integer;
        v_end := v_start + pg_catalog.make_interval(mins => v_duration);
      END IF;
    EXCEPTION WHEN data_exception THEN
      v_start := NULL;
      v_end := NULL;
    END;

    IF v_professional IS NULL OR pg_catalog.char_length(v_professional) NOT BETWEEN 1 AND 200 OR v_professional ~ '\s' THEN
      v_reason := 'sem_profissional';
    ELSIF NOT EXISTS (SELECT 1 FROM public.company_memberships AS cm
                       WHERE cm.tenant_id = v_record.tenant_id AND cm.company_id = v_record.company_id AND cm.status = 'active' AND cm.user_id = v_professional)
          AND NOT EXISTS (SELECT 1 FROM public.tenant_memberships AS tm
                           WHERE tm.tenant_id = v_record.tenant_id AND tm.status = 'active' AND tm.role = ANY (ARRAY['tenant_owner', 'tenant_admin'])
                             AND tm.user_id = v_professional) THEN
      -- A mesma regra do serviço (pessoa ativa da empresa): só converte o que a API nova aceita criar e remarcar.
      v_reason := 'profissional_sem_vinculo';
    ELSIF v_start IS NULL OR v_end IS NULL THEN
      v_reason := 'data_invalida';
    ELSIF v_end <= v_start OR (v_end - v_start) < '00:05:00'::interval OR (v_end - v_start) > '24:00:00'::interval THEN
      -- FIX-F5-O2: de 5 min (APPOINTMENT_MIN_DURATION_MIN) a 24 h (APPOINTMENT_MAX_DURATION_MIN), a mesma faixa da API nova:
      -- o convertido curto demais não poderia ser remarcado pela tela.
      v_reason := 'duracao_invalida';
    ELSIF v_status IS NULL OR NOT (v_status = ANY (ARRAY['agendado', 'confirmado', 'concluido', 'cancelado', 'faltou'])) THEN
      v_reason := 'estado_invalido';
    END IF;

    IF v_reason IS NULL THEN
      v_type := CASE WHEN (v_record.data ->> 'type') = ANY (ARRAY['reuniao', 'demo', 'ligacao', 'visita', 'servico', 'outro'])
                     THEN v_record.data ->> 'type' ELSE 'outro' END;
      v_title := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(v_record.data ->> 'title'), ''), 'Agendamento do sistema anterior'), 200);
      v_notes := pg_catalog.left(NULLIF(pg_catalog.btrim(v_record.data ->> 'notes'), ''), 5000);
      v_actor := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(v_record.created_by), ''), 'migracao-f5-agenda'), 200);
      v_customer := NULL;
      v_unit := NULL;
      IF (v_record.data ->> 'clientId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT p.id INTO v_customer FROM public.parties AS p
         WHERE p.tenant_id = v_record.tenant_id AND p.company_id = v_record.company_id AND p.id = (v_record.data ->> 'clientId')::uuid AND p.deleted_at IS NULL;
      END IF;
      IF (v_record.data ->> 'businessUnitId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT b.id INTO v_unit FROM public.business_units AS b
         WHERE b.tenant_id = v_record.tenant_id AND b.company_id = v_record.company_id AND b.id = (v_record.data ->> 'businessUnitId')::uuid;
      END IF;
      BEGIN
        INSERT INTO public.appointments (tenant_id, company_id, professional_member_id, customer_party_id, business_unit_id, starts_at, ends_at,
          status, type, title, notes, outside_working_hours, version, legacy_record_id, created_at, updated_at, created_by, updated_by)
        VALUES (v_record.tenant_id, v_record.company_id, v_professional, v_customer, v_unit, v_start, v_end, v_status, v_type, v_title, v_notes,
          false, 1, v_record.id, v_record.created_at, v_record.updated_at, v_actor, v_actor)
        RETURNING id INTO v_new;
      EXCEPTION
        WHEN exclusion_violation THEN v_reason := 'conflito_de_horario';
        WHEN check_violation OR foreign_key_violation OR not_null_violation OR data_exception THEN v_reason := 'dados_invalidos';
      END;
    END IF;

    legacy_tenant_id := v_record.tenant_id; legacy_company_id := v_record.company_id; legacy_record_id := v_record.id;
    appointment_id := v_new;
    outcome := CASE WHEN v_new IS NULL THEN 'nao_convertido' ELSE 'convertido' END;
    reason := v_reason;
    RETURN NEXT;
  END LOOP;
END;
$backfill$;
ALTER FUNCTION dz23_private.f5_appointments_backfill_legacy() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_appointments_backfill_legacy() FROM PUBLIC;

-- 3. Gatilhos ---------------------------------------------------------------------------------------------------------

CREATE TRIGGER trg_appointments_guard BEFORE UPDATE OR DELETE ON public.appointments
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_appointment_guard();
CREATE TRIGGER trg_appointment_requests_append_only BEFORE UPDATE OR DELETE ON public.appointment_requests
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_appointment_reject_mutation();
CREATE TRIGGER trg_appointment_requests_no_truncate BEFORE TRUNCATE ON public.appointment_requests
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_appointment_reject_mutation();

-- 4. RLS e privilégios ------------------------------------------------------------------------------------------------

ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointments FORCE ROW LEVEL SECURITY;
CREATE POLICY appointments_app_select ON public.appointments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY appointments_app_insert ON public.appointments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY appointments_app_update ON public.appointments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY appointments_migrator ON public.appointments TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.professional_working_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.professional_working_hours FORCE ROW LEVEL SECURITY;
CREATE POLICY professional_working_hours_app_select ON public.professional_working_hours FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_working_hours_app_insert ON public.professional_working_hours FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_working_hours_app_update ON public.professional_working_hours FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_working_hours_app_delete ON public.professional_working_hours FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_working_hours_migrator ON public.professional_working_hours TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.professional_time_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.professional_time_off FORCE ROW LEVEL SECURITY;
CREATE POLICY professional_time_off_app_select ON public.professional_time_off FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_time_off_app_insert ON public.professional_time_off FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_time_off_app_delete ON public.professional_time_off FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY professional_time_off_migrator ON public.professional_time_off TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.appointment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointment_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY appointment_requests_app_select ON public.appointment_requests FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY appointment_requests_app_insert ON public.appointment_requests FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY appointment_requests_migrator ON public.appointment_requests TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.appointments FROM PUBLIC;
REVOKE ALL ON TABLE public.appointments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.appointments TO dz23_app;
REVOKE ALL ON TABLE public.professional_working_hours FROM PUBLIC;
REVOKE ALL ON TABLE public.professional_working_hours FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.professional_working_hours TO dz23_app;
REVOKE ALL ON TABLE public.professional_time_off FROM PUBLIC;
REVOKE ALL ON TABLE public.professional_time_off FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, DELETE ON TABLE public.professional_time_off TO dz23_app;
REVOKE ALL ON TABLE public.appointment_requests FROM PUBLIC;
REVOKE ALL ON TABLE public.appointment_requests FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.appointment_requests TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------------
DO $f5e2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_tables constant text[] := ARRAY['appointments', 'professional_working_hours', 'professional_time_off', 'appointment_requests'];
  v_update constant text[] := ARRAY['appointments', 'professional_working_hours'];
  v_delete constant text[] := ARRAY['professional_working_hours', 'professional_time_off'];
  v_functions constant text[] := ARRAY['dz23_private.f5_appointment_reject_mutation()', 'dz23_private.f5_appointment_guard()',
                                       'dz23_private.f5_appointments_backfill_legacy()'];
  v_table text;
  v_relation pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_privilege text;
  v_function text;
  v_definer text;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    v_relation := pg_catalog.to_regclass('public.' || v_table);
    IF v_relation IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_relation AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'];
    IF v_table = ANY (v_update) THEN
      v_policies := v_policies || (v_table || '_app_update');
    END IF;
    IF v_table = ANY (v_delete) THEN
      v_policies := v_policies || (v_table || '_app_delete');
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_relation AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_relation AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_POLICY_MISSING:%', v_table;
    END IF;
    -- dz23_app: SELECT e INSERT sempre (um privilégio por vez: a lista com vírgula aceita QUALQUER um, lição F4-FIX-O8).
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
      IF NOT pg_catalog.has_table_privilege('dz23_app', v_relation, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_AGENDA_PRIVILEGE:dz23_app:%:%', v_table, v_privilege;
      END IF;
    END LOOP;
    IF (v_table = ANY (v_update)) <> pg_catalog.has_table_privilege('dz23_app', v_relation, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_PRIVILEGE:dz23_app:%:UPDATE', v_table;
    END IF;
    IF (v_table = ANY (v_delete)) <> pg_catalog.has_table_privilege('dz23_app', v_relation, 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_PRIVILEGE:dz23_app:%:DELETE', v_table;
    END IF;
    FOREACH v_privilege IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege('dz23_app', v_relation, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_AGENDA_PRIVILEGE:dz23_app:%:%', v_table, v_privilege;
      END IF;
    END LOOP;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_relation, 'SELECT') OR pg_catalog.has_table_privilege(v_role, v_relation, 'INSERT')
         OR pg_catalog.has_table_privilege(v_role, v_relation, 'UPDATE') OR pg_catalog.has_table_privilege(v_role, v_relation, 'DELETE')
         OR pg_catalog.has_table_privilege(v_role, v_relation, 'TRUNCATE') OR pg_catalog.has_any_column_privilege(v_role, v_relation, 'SELECT')
         OR pg_catalog.has_any_column_privilege(v_role, v_relation, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F5_AGENDA_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.appointment_requests', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.professional_time_off', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_PRIVILEGE:dz23_app:colunas';
  END IF;
  -- As três exclusões (contype = 'x') que fazem o banco recusar conflito de horário e expediente sobreposto.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k
       WHERE k.contype = 'x' AND (k.conrelid, k.conname) IN (
         ('public.appointments'::pg_catalog.regclass, 'appointments_professional_no_overlap'),
         ('public.professional_working_hours'::pg_catalog.regclass, 'professional_working_hours_no_overlap'),
         ('public.professional_working_hours'::pg_catalog.regclass, 'professional_working_hours_one_time_zone'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_CONSTRAINT_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.appointments'::pg_catalog.regclass, 'trg_appointments_guard'),
           ('public.appointment_requests'::pg_catalog.regclass, 'trg_appointment_requests_append_only'),
           ('public.appointment_requests'::pg_catalog.regclass, 'trg_appointment_requests_no_truncate'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_TRIGGER_MISSING';
  END IF;
  FOREACH v_function IN ARRAY v_functions LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = pg_catalog.to_regprocedure(v_function) AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = pg_catalog.to_regprocedure(v_function)
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_AGENDA_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  -- Toda função com privilégio de dono nos esquemas da aplicação continua com dono dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_definer
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_definer IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_DEFINER_OWNER:%', v_definer;
  END IF;
END
$f5e2_check$;

SET LOCAL search_path TO DEFAULT;
