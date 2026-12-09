-- Desfaz a 20261203001500_f3_dda.sql (F3-D6). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001500_f3_dda.sql  COMMIT;
-- Depois apague a linha 20261203001500_f3_dda.sql de schema_migrations e volte o código
-- (backend/api/src/banking/dda, plugins/banking-dda.ts, o fragmento f3-dda, a ligação no app.ts e a linha
-- dda-sync do scheduler/finance-jobs.ts).
--
-- RECUSA (F3-FIX8; não muda nada) quando há boleto do DDA guardado, de qualquer empresa
-- (DZ23_F3_DDA_DOWN_HAS_ROWS): o DROP apagaria a ligação boleto → título e a linha digitável guardada aqui. Os
-- títulos a pagar já lançados a partir do DDA ficariam no razão (fin_documents com origin 'dda'). Exporte/arquive
-- fin_dda_boletos antes. A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off: a tabela
-- tem FORCE RLS, e "vazio" lido sob RLS mentiria). Com migração posterior dependendo desta tabela, o DROP falha
-- pelas FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d6_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3d6_down_role$;

-- F3-FIX8 (D): recusa com dado, à prova de RLS (o mesmo padrão dos downs da F0 na F3-DOWNS). A tabela pode não
-- existir (down repetido): aí não há o que conferir.
DO $f3d6_down_rows$
BEGIN
  IF pg_catalog.to_regclass('public.fin_dda_boletos') IS NOT NULL THEN
    LOCK TABLE public.fin_dda_boletos IN ACCESS EXCLUSIVE MODE;
    ALTER TABLE public.fin_dda_boletos NO FORCE ROW LEVEL SECURITY;
    PERFORM pg_catalog.set_config('row_security', 'off', true);
    PERFORM 1 FROM public.fin_dda_boletos LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_DDA_DOWN_HAS_ROWS'
        USING HINT = 'Há boletos do DDA guardados: o down apagaria a ligação boleto → título. Exporte/arquive antes.';
    END IF;
    PERFORM pg_catalog.set_config('row_security', 'on', true);
    ALTER TABLE public.fin_dda_boletos FORCE ROW LEVEL SECURITY;
  END IF;
END
$f3d6_down_rows$;

DROP TABLE IF EXISTS public.fin_dda_boletos;
DROP FUNCTION IF EXISTS dz23_private.fin_dda_boleto_guard();

SET LOCAL search_path TO DEFAULT;
