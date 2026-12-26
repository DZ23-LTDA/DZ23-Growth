-- SEG-13: a venda feita sem internet abaixo da alçada de desconto da empresa entra e espera a decisão de outra pessoa.
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- public.pos_offline_sales ganha a situação da aprovação (approval_state: nula = não precisou; pendente | aprovada | contestada),
-- a diferença em centavos abaixo do catálogo, quem decidiu, quando e o motivo. A venda em si não muda.
-- A guarda da tabela passa a aceitar só essa decisão, uma vez, por quem não enviou a venda nem abriu o turno dela; o que chegou do
-- aparelho e a resolução da pendência de estoque seguem as regras de antes, e a exceção da anonimização (20261213001800) continua igual.
--
-- Dados: nenhuma linha muda (colunas novas nulas, sem DEFAULT). Reversão manual: scripts/down/20261229000210_seg_alcada_da_venda_sem_internet.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segalc_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ALCADA_OFFLINE_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segalc_role$;

ALTER TABLE public.pos_offline_sales
  ADD COLUMN approval_state text,
  ADD COLUMN approval_diff_cents bigint,
  ADD COLUMN approval_decided_at timestamp with time zone,
  ADD COLUMN approval_decided_by text,
  ADD COLUMN approval_note text,
  ADD CONSTRAINT pos_offline_sales_approval_check CHECK (
    (approval_state IS NULL AND approval_diff_cents IS NULL AND approval_decided_at IS NULL AND approval_decided_by IS NULL AND approval_note IS NULL)
    OR (approval_state = 'pendente' AND sale_id IS NOT NULL AND approval_diff_cents IS NOT NULL AND approval_diff_cents >= 0
        AND approval_decided_at IS NULL AND approval_decided_by IS NULL AND approval_note IS NULL)
    OR (approval_state IN ('aprovada', 'contestada') AND sale_id IS NOT NULL AND approval_diff_cents IS NOT NULL AND approval_diff_cents >= 0
        AND approval_decided_at IS NOT NULL AND approval_decided_by IS NOT NULL AND pg_catalog.btrim(approval_decided_by) <> ''
        AND pg_catalog.char_length(approval_decided_by) <= 200 AND (approval_note IS NULL OR pg_catalog.char_length(approval_note) <= 500)
        AND (approval_state = 'aprovada' OR (approval_note IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(approval_note)) >= 10))));
COMMENT ON COLUMN public.pos_offline_sales.approval_state IS 'SEG-13: aprovação da venda abaixo da alçada (nula = não precisou; pendente; aprovada; contestada).';
COMMENT ON COLUMN public.pos_offline_sales.approval_diff_cents IS 'SEG-13: quanto a venda ficou abaixo do catálogo, em centavos, na chegada.';
CREATE INDEX pos_offline_sales_approval_idx ON public.pos_offline_sales USING btree (tenant_id, company_id, received_at DESC, id DESC) WHERE (approval_state = 'pendente'::text);
CREATE OR REPLACE FUNCTION dz23_private.f5_pos_offline_sales_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $segalc_guard$
DECLARE
  resolution_changed boolean := NEW.state IS DISTINCT FROM OLD.state OR NEW.resolution IS DISTINCT FROM OLD.resolution
    OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by;
  approval_changed boolean := NEW.approval_state IS DISTINCT FROM OLD.approval_state OR NEW.approval_decided_at IS DISTINCT FROM OLD.approval_decided_at
    OR NEW.approval_decided_by IS DISTINCT FROM OLD.approval_decided_by OR NEW.approval_note IS DISTINCT FROM OLD.approval_note;
BEGIN
  -- FIX-O11D: só a anonimização do titular (função SECURITY DEFINER do migrador, chave local ligada) troca a observação livre do
  -- corpo guardado; nenhuma outra coluna nem outra chave do corpo muda.
  IF CURRENT_USER = 'dz23_migrator'
     AND COALESCE(pg_catalog.current_setting('dz23.f5_lgpd_pos', true), '') = 'on'
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['payload', 'updated_at', 'updated_by']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['payload', 'updated_at', 'updated_by'])
     AND (NEW.payload - 'observations') IS NOT DISTINCT FROM (OLD.payload - 'observations')
     AND pg_catalog.jsonb_typeof(NEW.payload -> 'observations') = ANY (ARRAY['string', 'null']) THEN
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR NEW.client_sale_id IS DISTINCT FROM OLD.client_sale_id OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
     OR NEW.register_id IS DISTINCT FROM OLD.register_id OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR NEW.sold_at IS DISTINCT FROM OLD.sold_at OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.reason_message IS DISTINCT FROM OLD.reason_message
     OR NEW.conflicts IS DISTINCT FROM OLD.conflicts OR NEW.late_sync IS DISTINCT FROM OLD.late_sync OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.approval_diff_cents IS DISTINCT FROM OLD.approval_diff_cents THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_IMMUTABLE',
      DETAIL = 'O que chegou do aparelho (corpo, datas, estado da chegada, conflitos) não muda; só a resolução da pendência é gravada.';
  END IF;
  -- A aprovação da alçada é decidida uma vez, por quem não enviou a venda nem abriu o turno dela, e não depende da pendência de estoque.
  IF approval_changed THEN
    IF OLD.approval_state IS DISTINCT FROM 'pendente' OR NEW.approval_state IS NULL OR NEW.approval_state NOT IN ('aprovada', 'contestada') THEN
      RAISE EXCEPTION 'POS_OFFLINE_APPROVAL_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_APPROVAL_TRANSITION_INVALID',
        DETAIL = 'A aprovação pendente é decidida uma vez (aprovada ou contestada).';
    END IF;
    IF NEW.approval_decided_by = OLD.created_by
       OR EXISTS (SELECT 1 FROM public.pos_cash_registers AS r
                   WHERE r.id = OLD.register_id AND r.tenant_id = OLD.tenant_id AND r.company_id = OLD.company_id AND r.created_by = NEW.approval_decided_by) THEN
      RAISE EXCEPTION 'POS_OFFLINE_APPROVAL_OTHER_PERSON' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_APPROVAL_OTHER_PERSON',
        DETAIL = 'Quem vendeu ou enviou a venda não decide a aprovação dela.';
    END IF;
  END IF;
  IF (resolution_changed OR NOT approval_changed) AND (OLD.resolved_at IS NOT NULL
     OR NOT ((NEW.state = OLD.state AND NEW.resolution IS NOT DISTINCT FROM OLD.resolution AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at)
          OR (OLD.state = 'pendencia_estoque' AND NEW.resolved_at IS NOT NULL
              AND ((NEW.state = 'aceita' AND NEW.resolution = 'baixada') OR (NEW.state = 'pendencia_estoque' AND NEW.resolution = 'estornada'))))) THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_SALE_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Só a pendência de estoque é resolvida, uma vez (de %s para %s).', OLD.state, NEW.state);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$segalc_guard$;
ALTER FUNCTION dz23_private.f5_pos_offline_sales_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_offline_sales_guard() FROM PUBLIC;
GRANT UPDATE (approval_state, approval_decided_at, approval_decided_by, approval_note) ON TABLE public.pos_offline_sales TO dz23_app;

-- Conferência final. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segalc_check$
BEGIN
  IF pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', 'approval_diff_cents', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', 'approval_state', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', 'payload', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_SEG_ALCADA_OFFLINE_PRIVILEGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.pos_offline_sales'::regclass AND tgname = 'trg_pos_offline_sales_guard' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_SEG_ALCADA_OFFLINE_TRIGGER_MISSING';
  END IF;
END
$segalc_check$;

SET LOCAL search_path TO DEFAULT;
