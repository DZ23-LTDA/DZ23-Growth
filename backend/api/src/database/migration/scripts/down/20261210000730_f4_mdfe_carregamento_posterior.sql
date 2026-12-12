-- Reversão MANUAL da F4-M3 complemento (20261210000730_f4_mdfe_carregamento_posterior.sql). Rodar como dz23_migrator, numa
-- transação. Recusa (DOWN_HAS_ROWS) se houver pedido de inclusão de DF-e ou manifesto com carregamento posterior (dado
-- fiscal com guarda legal). Sem eles: apaga a tabela de inclusões, devolve a guarda dos filhos da 20261210000720, o CHECK
-- F26 de linha e tira a coluna later_loading. Não toca em fiscal_documents.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m3b_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_MIGRATION_ROLE:%', CURRENT_USER;
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_manifest_dfe_inclusions') IS NOT NULL THEN
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.fiscal_manifest_dfe_inclusions' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DOWN_HAS_ROWS:fiscal_manifest_dfe_inclusions:%', v_count USING HINT = 'Há inclusões de DF-e gravadas; a reversão não apaga dado fiscal.';
    END IF;
  END IF;
  EXECUTE 'SELECT pg_catalog.count(*) FROM public.fiscal_manifests WHERE later_loading' INTO v_count;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DOWN_HAS_ROWS:fiscal_manifests.later_loading:%', v_count USING HINT = 'Há manifestos com carregamento posterior; a reversão não apaga dado fiscal.';
  END IF;
END
$f4m3b_down$;

DROP TABLE IF EXISTS public.fiscal_manifest_dfe_inclusions;

CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_manifest_child_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $child$
DECLARE
  v_end_uf text;
BEGIN
  SELECT m.end_uf INTO v_end_uf
    FROM public.fiscal_manifests AS m
   WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.id = NEW.manifest_id AND m.row_version = NEW.manifest_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FISCAL_MANIFEST_CHILD_VERSION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_CHILD_VERSION',
      DETAIL = 'As listas do manifesto só são gravadas para a versão atual.';
  END IF;
  IF TG_TABLE_NAME = 'fiscal_manifest_unloadings' THEN
    IF left(NEW.city_ibge, 2) IS DISTINCT FROM dz23_private.f4_uf_ibge(v_end_uf) THEN
      RAISE EXCEPTION 'FISCAL_MANIFEST_UNLOADING_UF' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_UNLOADING_UF',
        DETAIL = 'O município de descarregamento tem de ser da UF de fim do manifesto (MOC MDF-e 3.00b Anexo I, F11).';
    END IF;
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$child$;
ALTER FUNCTION dz23_private.f4_fiscal_manifest_child_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_manifest_child_guard() FROM PUBLIC;

ALTER TABLE public.fiscal_manifest_unloadings ADD CONSTRAINT fiscal_manifest_unloadings_documents_check
  CHECK ((pg_catalog.cardinality(cte_keys) + pg_catalog.cardinality(nfe_keys)) >= 1);
ALTER TABLE public.fiscal_manifests DROP CONSTRAINT IF EXISTS fiscal_manifests_later_loading_check;
ALTER TABLE public.fiscal_manifests DROP COLUMN IF EXISTS later_loading;

SET LOCAL search_path TO DEFAULT;
