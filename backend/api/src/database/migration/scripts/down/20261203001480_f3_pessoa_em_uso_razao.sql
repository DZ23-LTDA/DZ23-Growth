-- Desfaz a 20261203001480_f3_pessoa_em_uso_razao.sql (F3-C4). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001480_f3_pessoa_em_uso_razao.sql  COMMIT;
-- Depois apague a linha 20261203001480_f3_pessoa_em_uso_razao.sql de schema_migrations.
--
-- Volta a guarda da exclusão de pessoa à versão da F2-FIX17 (título do Financeiro antigo em
-- workspace_records). ATENÇÃO: depois disto, pessoa só com título do razão volta a poder ser excluída
-- direto no banco (a API continua conferindo o razão).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_MIGRATION_ROLE:%', CURRENT_USER;
  END IF;
END
$f3c4_down_role$;

CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $party_delete$
BEGIN
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- O UPDATE já trava a linha sem conflitar com a trava da FK; aqui ela sobe para FOR UPDATE e espera
  -- quem está gravando uma venda para esta pessoa. A conferência abaixo roda com fotografia nova.
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.id
     FOR UPDATE;
  -- (Conferência em tempo de execução, com o RLS de quem grava — não é trava de migração.)
  PERFORM 1 FROM public.sales_documents d
    WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.party_id = OLD.id AND d.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.sales_contracts c
    WHERE c.tenant_id = OLD.tenant_id AND c.company_id = OLD.company_id AND c.party_id = OLD.id AND c.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.crm_opportunities o
    WHERE o.tenant_id = OLD.tenant_id AND o.company_id = OLD.company_id AND o.party_id = OLD.id AND o.deleted_at IS NULL
  UNION ALL
  -- F2-FIX17: título do Financeiro (a receber ou a pagar) vivo com a pessoa.
  SELECT 1 FROM public.workspace_records w
    WHERE w.tenant_id = OLD.tenant_id AND w.company_id = OLD.company_id AND w.resource = 'finance'
      AND w.deleted_at IS NULL AND w.data ->> 'partyId' = OLD.id::text
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_IN_USE',
      DETAIL = 'A pessoa tem venda, contrato, oportunidade ou título no Financeiro: inative em vez de excluir.';
  END IF;
  RETURN NEW;
END;
$party_delete$;
REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;

SET LOCAL search_path TO DEFAULT;
