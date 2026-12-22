-- Junção da onda 1 da F5 (F5-E1, juncoes.md item 7; PEND-85): classe de guarda `ordem_servico` na matriz global, a
-- classe 19 de docs/security/matriz-de-guarda.md §3 — os DOIS lados juntos: esta linha em public.privacy_retention_policies
-- e a mesma política em backend/api/src/privacy/retention/retention-policy.ts (f3-guarda.integration.test.ts exige tabela =
-- catálogo, e a mesma data no TypeScript e no SQL). Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Prazo "a validar com contador e advogado" (PEND-85): enquanto a validar, NÃO expira. Para isso a matriz ganha a regra
-- `indeterminado` (sem quantidade): dz23_private.privacy_retention_until devolve NULO para ela (como a guarda estendida).
-- A proposta técnica para a validação (31/12 do 5º ano depois da conclusão, do faturamento ou do cancelamento da OS, com
-- guarda estendida enquanto a venda ou o título da OS estiver vivo) fica no texto da base legal; quando validada, entra
-- como versão 2 da classe (linha nova; a tabela é só-inserção).
--
--   1. CHECK privacy_retention_policies_rule_check passa a aceitar 'indeterminado' com amount nulo (só amplia: as 9
--      linhas da F3 continuam valendo).
--   2. Semente da classe 19 `ordem_servico` (versão 1, a validar). Os anexos da OS (public.service_order_attachments,
--      20261213000350) já nascem com retention_class = 'ordem_servico' (CHECK) e nunca são apagados (gatilho).
--   3. dz23_private.privacy_retention_until: o corpo da 20261203001801 (F3-FIX9) com UM ramo novo, 'indeterminado' → NULO,
--      logo depois de achar a classe e ANTES de validar a data do fato (FIX-F5-O1: OS sem data de conclusão não estoura).
--
-- A tabela da política é global (sem RLS) e só-inserção (gatilho reject_audit_mutation): nada existente muda.
-- lock_timeout curto: a tabela tem 9 linhas. Reversão manual: scripts/down/20261213000360_f5_guarda_ordem_servico.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5guardaos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.privacy_retention_policies') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.privacy_retention_until(text, date, date[], boolean)') IS NULL
     OR pg_catalog.to_regclass('public.service_order_attachments') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261203001801 (guarda por classe, F3-FIX9) e a 20261213000350 (ordens de serviço, F5-E1).';
  END IF;
  -- (Tabela de política global, sem RLS: checagem de esquema, não de dado da empresa.)
  PERFORM 1 FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico' OR p.class_number = 19;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_ALREADY_SEEDED'
      USING HINT = 'A classe ordem_servico (19) já está na matriz; nova versão é linha nova numa migração própria.';
  END IF;
END
$f5guardaos_role$;

-- 1. Regra nova 'indeterminado' (sem quantidade) ------------------------------------------------------------------------
ALTER TABLE public.privacy_retention_policies DROP CONSTRAINT privacy_retention_policies_rule_check;
ALTER TABLE public.privacy_retention_policies
  ADD CONSTRAINT privacy_retention_policies_rule_check CHECK (((rule = ANY (ARRAY['fim_do_ano', 'dias', 'meses'])) AND (amount BETWEEN 1 AND 36500))
    OR ((rule = ANY (ARRAY['maior_ligado', 'indeterminado'])) AND (amount IS NULL)));

-- 2. Semente da classe 19 (os MESMOS valores de retention-policy.ts) ----------------------------------------------------
INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
VALUES
  ('ordem_servico', 19, 1, 'Ordem de serviço (fotos, traço e aceite do cliente)', 'conclusao_faturamento_ou_cancelamento_da_os', 'indeterminado', NULL, false, true, 'LGPD art. 16, I; CDC arts. 26 e 27; CC art. 206, §5º, I (a validar) — ordem de serviço, fotos, traço e aceite: prazo a validar com contador e advogado (PEND-85); enquanto a validar, não expira. Proposta técnica: 31/12 do 5º ano depois da conclusão', 'a_definir', 'proposta_tecnica', true, 'migracao:20261213000360');

-- 3. Prazo: 'indeterminado' → NULO (não vence) --------------------------------------------------------------------------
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
  -- Junção F5 onda 1 (PEND-85): prazo ainda a validar com contador e advogado — não vence (nulo), com ou sem ligado.
  IF v_policy.rule = 'indeterminado' THEN
    RETURN NULL;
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

-- Conferência final (falha fechada) -------------------------------------------------------------------------------------
DO $f5guardaos_check$
DECLARE
  v_row public.privacy_retention_policies%ROWTYPE;
BEGIN
  SELECT p.* INTO v_row FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico';
  IF NOT FOUND OR v_row.class_number <> 19 OR v_row.version <> 1 OR v_row.rule <> 'indeterminado' OR v_row.amount IS NOT NULL
     OR NOT v_row.a_validar OR v_row.validated_at IS NOT NULL
     OR pg_catalog.char_length(v_row.legal_basis) > 300 THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_SEED';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.privacy_retention_policies) <> 10
     OR (SELECT pg_catalog.count(DISTINCT p.class_number) FROM public.privacy_retention_policies AS p) <> 10 THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_MATRIX';
  END IF;
  -- Não vence: sem ligado, com ligado e com trava; as classes da F3 continuam com a mesma conta.
  IF dz23_private.privacy_retention_until('ordem_servico', DATE '2020-01-01') IS NOT NULL
     OR dz23_private.privacy_retention_until('ordem_servico', DATE '2020-01-01', ARRAY[DATE '2021-12-31']) IS NOT NULL
     OR dz23_private.privacy_retention_until('ordem_servico', DATE '2020-01-01', NULL, true) IS NOT NULL
     -- FIX-F5-O1: OS ainda sem data do fato (não concluída) também não vence, em vez de estourar a validação da data.
     OR dz23_private.privacy_retention_until('ordem_servico', NULL) IS NOT NULL
     OR dz23_private.privacy_retention_until('titulo', DATE '2020-06-15') IS DISTINCT FROM DATE '2025-12-31'
     OR dz23_private.privacy_retention_until('cadastro', DATE '2026-12-10') IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_UNTIL';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS f
   WHERE f.oid = pg_catalog.to_regprocedure('dz23_private.privacy_retention_until(text, date, date[], boolean)')
     AND f.proowner = (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator')
     AND NOT f.prosecdef AND f.proconfig = ARRAY['search_path=pg_catalog'];
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_FUNCTION';
  END IF;
END
$f5guardaos_check$;

SET LOCAL search_path TO DEFAULT;
