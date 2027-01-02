-- R27-MOTOR: devolução de nota emitida cuja NF-e ainda não pode sair. O pedido fica gravado, o dinheiro entra na hora, a mercadoria vai para a fila
-- de conferência do estoque e a nota fica pendente. Migração para a frente, como dz23_migrator; não altera nem apaga dado.
--
--   1. public.fiscal_return_requests.settled_by_hand_cents: quanto do valor a pessoa já tinha descontado ou devolvido por fora. O financeiro lança só o
--      resto, agora e quando a nota sair. Coluna nova com padrão 0: a versão anterior do programa continua gravando sem conhecê-la.
--   2. public.fiscal_return_holds, só-inserção: um fato por linha, no máximo um de cada por pedido (chave primária).
--        guardada  o dinheiro foi lançado, com o valor e o ambiente daquele momento, e a tarefa foi aberta;
--        desfeita  a pessoa voltou atrás antes de a nota sair, com o motivo.
--      `same_key` + `sequence`: o mesmo pedido (nota original, itens e quantidades) não fica guardado duas vezes. A sequência só anda quando a anterior
--      foi desfeita ou já tem nota; duas pessoas ao mesmo tempo disputam a mesma sequência e uma delas é recusada pelo banco.
--      `desfeita` só existe sobre um `guardada` (chave estrangeira para a própria tabela).
--      RLS por dz23.tenant_id/dz23.company_id; o programa só lê e insere.
-- Volta: scripts/down/20261228000390_fiscal_devolucao_guardada.sql (recusa se houver devolução guardada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $guardada_papel$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_return_requests') IS NULL OR pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_DEPENDENCY_MISSING' USING HINT = 'A migração 20261210001310 precisa estar aplicada.';
  END IF;
END
$guardada_papel$;

ALTER TABLE public.fiscal_return_requests
  ADD COLUMN settled_by_hand_cents bigint DEFAULT 0 NOT NULL,
  ADD CONSTRAINT fiscal_return_requests_by_hand_check CHECK (settled_by_hand_cents = 0
    OR (settled_by_hand_cents > 0 AND kind = 'devolucao'::text AND source = 'emitida'::text)) NOT VALID,
  ADD CONSTRAINT fiscal_return_requests_scope_key UNIQUE (tenant_id, company_id, id);
ALTER TABLE public.fiscal_return_requests VALIDATE CONSTRAINT fiscal_return_requests_by_hand_check;
COMMENT ON COLUMN public.fiscal_return_requests.settled_by_hand_cents IS
  'Quanto do valor da devolução a pessoa informou que já descontou ou devolveu por fora; o financeiro lança só o resto.';

CREATE TABLE public.fiscal_return_holds (
    request_id uuid NOT NULL,
    event text NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    held_event text,
    same_key text,
    sequence integer,
    amount_cents bigint,
    environment text,
    task_id uuid,
    reason text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fiscal_return_holds_pkey PRIMARY KEY (tenant_id, company_id, request_id, event),
    CONSTRAINT fiscal_return_holds_same_key UNIQUE (tenant_id, company_id, same_key, sequence),
    CONSTRAINT fiscal_return_holds_request_fkey FOREIGN KEY (tenant_id, company_id, request_id)
      REFERENCES public.fiscal_return_requests (tenant_id, company_id, id),
    CONSTRAINT fiscal_return_holds_held_fkey FOREIGN KEY (tenant_id, company_id, request_id, held_event)
      REFERENCES public.fiscal_return_holds (tenant_id, company_id, request_id, event),
    -- `IS TRUE`: coluna vazia recusa em vez de passar.
    CONSTRAINT fiscal_return_holds_event_check CHECK ((
      (event = 'guardada'::text AND held_event IS NULL AND reason IS NULL AND task_id IS NOT NULL AND same_key ~ '^[0-9a-f]{64}$' AND sequence >= 0
        AND amount_cents > 0 AND environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text]))
      OR (event = 'desfeita'::text AND held_event = 'guardada'::text AND pg_catalog.char_length(reason) BETWEEN 5 AND 500 AND same_key IS NULL AND sequence IS NULL
        AND amount_cents IS NULL AND environment IS NULL AND task_id IS NULL)) IS TRUE),
    CONSTRAINT fiscal_return_holds_people_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);
COMMENT ON TABLE public.fiscal_return_holds IS
  'Devolução guardada: o que foi feito antes de a nota poder sair, e se a pessoa voltou atrás. Só-inserção, um fato de cada por pedido.';

CREATE TRIGGER trg_fiscal_return_holds_append_only BEFORE UPDATE OR DELETE ON public.fiscal_return_holds
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_return_holds_no_truncate BEFORE TRUNCATE ON public.fiscal_return_holds
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

ALTER TABLE public.fiscal_return_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_return_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_return_holds_app_select ON public.fiscal_return_holds FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_return_holds_app_insert ON public.fiscal_return_holds FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_return_holds_migrator ON public.fiscal_return_holds TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.fiscal_return_holds FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_return_holds FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_return_holds TO dz23_app;

DO $guardada_confere$
DECLARE
  v_role text;
  v_privilege text;
  v_policies constant text[] := ARRAY['fiscal_return_holds_app_select', 'fiscal_return_holds_app_insert', 'fiscal_return_holds_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fiscal_return_holds'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.array_agg(p.polname::text ORDER BY p.polname) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_return_holds'::pg_catalog.regclass)
       IS DISTINCT FROM (SELECT pg_catalog.array_agg(name ORDER BY name) FROM pg_catalog.unnest(v_policies) AS name) THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_return_holds', v_privilege) IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege IN ('SELECT', 'INSERT')) THEN
        RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_PRIVILEGE:%:%', v_role, v_privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_return_holds'::pg_catalog.regclass) <> 2 THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_TRIGGER_MISSING';
  END IF;
END
$guardada_confere$;

SET LOCAL search_path TO DEFAULT;
