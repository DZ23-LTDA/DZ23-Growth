-- Desfaz a 20261213000360_f5_guarda_ordem_servico.sql (junção da onda 1 da F5). NÃO é aplicado pelo motor; rode à mão,
-- numa transação, como dz23_migrator, ANTES do down da 20261213000350 (ordens de serviço):
--   BEGIN; \i down/20261213000360_f5_guarda_ordem_servico.sql  COMMIT;
-- Depois apague a linha 20261213000360_f5_guarda_ordem_servico.sql de schema_migrations e volte o código (a classe
-- `ordem_servico` e a regra `indeterminado` de backend/api/src/privacy/retention/retention-policy.ts).
--
-- RECUSA (nada muda) quando há anexo de OS guardado sob a classe (DZ23_F5_GUARDA_OS_DOWN_HAS_ROWS) ou registro de guarda
-- com a classe. Sem eles: tira a linha da classe 19 (a tabela é só-inserção: o gatilho fica desligado SÓ para esta linha,
-- dentro desta transação, e volta ligado no fim), volta o CHECK da regra e o corpo da 20261203001801 da função de prazo.
-- FIX-F5-O1: RECUSA, sem mudar nada, fora de transação explícita (DZ23_F5_GUARDA_OS_DOWN_NOT_IN_TRANSACTION): um erro no
-- meio deixaria o gatilho de só-inserção desligado. A conferência final compara com a contagem de ANTES do down (sem
-- número fixo de classes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5guardaos_down$
DECLARE
  v_rows bigint := 0;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000360_f5_guarda_ordem_servico.sql  depois  COMMIT;';
  END IF;
  -- A política dz23_migrator das tabelas da OS (20261213000350) mostra todas as empresas ao migrador.
  IF pg_catalog.to_regclass('public.service_order_attachments') IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_rows FROM public.service_order_attachments AS a WHERE a.retention_class = 'ordem_servico';
  END IF;
  SELECT v_rows + (SELECT pg_catalog.count(*) FROM public.privacy_retention_records AS r WHERE r.policy_class = 'ordem_servico') INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há anexos de ordem de serviço (ou registros de guarda) sob a classe ordem_servico; a reversão não tira a classe de documento guardado.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.rule = 'indeterminado' AND p.policy_class <> 'ordem_servico') THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_RULE_IN_USE'
      USING HINT = 'Outra classe usa a regra indeterminado; reverta antes a migração dela.';
  END IF;
  -- Contagem de antes (só nesta transação), para a conferência final não depender de um número fixo de classes.
  PERFORM pg_catalog.set_config('dz23.f5_guarda_os_down_before',
    (SELECT pg_catalog.count(*) FROM public.privacy_retention_policies)::text, true);

ALTER TABLE public.privacy_retention_policies DISABLE TRIGGER trg_privacy_retention_policies_append_only;
DELETE FROM public.privacy_retention_policies WHERE policy_class = 'ordem_servico' AND version = 1;
ALTER TABLE public.privacy_retention_policies ENABLE TRIGGER trg_privacy_retention_policies_append_only;

ALTER TABLE public.privacy_retention_policies DROP CONSTRAINT privacy_retention_policies_rule_check;
ALTER TABLE public.privacy_retention_policies
  ADD CONSTRAINT privacy_retention_policies_rule_check CHECK (((rule = ANY (ARRAY['fim_do_ano', 'dias', 'meses'])) AND (amount BETWEEN 1 AND 36500))
    OR ((rule = 'maior_ligado') AND (amount IS NULL)));

-- O corpo da 20261203001801 (F3-FIX9), sem o ramo 'indeterminado'.
CREATE OR REPLACE FUNCTION dz23_private.privacy_retention_until(p_class text, p_fact date, p_linked date[] DEFAULT NULL, p_held boolean DEFAULT false) RETURNS date
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $until$
DECLARE
  v_policy public.privacy_retention_policies%ROWTYPE;
  v_linked date;
  v_until date;
BEGIN
  SELECT p.* INTO v_policy FROM public.privacy_retention_policies AS p WHERE p.policy_class = p_class ORDER BY p.version DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_CLASS_UNKNOWN' USING ERRCODE = '22023', DETAIL = pg_catalog.format('Classe %L não está na matriz de guarda.', p_class);
  END IF;
  IF p_fact IS NULL OR p_fact < DATE '1900-01-01' OR p_fact > DATE '9000-12-31' THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_DATE_INVALID' USING ERRCODE = '22023', DETAIL = 'Fato de referência sem data ou fora de 1900–9000.';
  END IF;
  IF v_policy.extended_hold
     AND (COALESCE(p_held, false)
          OR ((v_policy.follows_linked OR v_policy.rule = 'maior_ligado') AND p_linked IS NOT NULL AND pg_catalog.array_position(p_linked, NULL) IS NOT NULL)) THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.max(x.d) INTO v_linked FROM pg_catalog.unnest(COALESCE(p_linked, ARRAY[]::date[])) AS x(d);
  v_until := CASE v_policy.rule
    WHEN 'fim_do_ano' THEN pg_catalog.make_date(EXTRACT(year FROM p_fact)::integer + v_policy.amount, 12, 31)
    WHEN 'dias' THEN p_fact + v_policy.amount
    WHEN 'meses' THEN (p_fact + pg_catalog.make_interval(months => v_policy.amount))::date
    -- F3-FIX9 (item 13): sem nenhum registro ligado, NÃO vence (prazo nulo; falha fechada) até existir o prazo de
    -- inatividade da classe 7 (PEND-07). Antes: GREATEST(p_fact, NULL) = a data do fato (vencia no dia seguinte).
    WHEN 'maior_ligado' THEN CASE WHEN v_linked IS NULL THEN NULL ELSE GREATEST(p_fact, v_linked) END
  END;
  IF v_policy.follows_linked THEN
    v_until := GREATEST(v_until, v_linked);
  END IF;
  RETURN v_until;
END;
$until$;

BEGIN
  IF EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico')
     OR EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.rule = 'indeterminado')
     OR (SELECT pg_catalog.count(*) FROM public.privacy_retention_policies)
        IS DISTINCT FROM pg_catalog.current_setting('dz23.f5_guarda_os_down_before')::bigint - 1 THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_MATRIX';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.privacy_retention_policies'::regclass
                    AND t.tgname = 'trg_privacy_retention_policies_append_only' AND t.tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_TRIGGER';
  END IF;
END;
END
$f5guardaos_down$;

SET LOCAL search_path TO DEFAULT;
