-- Reversão manual da 20261229000760 (não roda no motor). Antes: volte o código da API para a versão anterior.
-- Com aceite gravado a volta é recusada: a origem é prova e não sai junto sem cópia. Guarde a tabela antes e esvazie-a.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_aceite_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACEITE_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  LOCK TABLE public.billing_consent_origins IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.billing_consent_origins) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACEITE_DOWN_DATA' USING HINT = 'Há aceite gravado. Guarde uma cópia da tabela e esvazie-a antes de voltar.';
  END IF;
END
$seg_aceite_down$;

DROP FUNCTION public.billing_consent_origins_purge();
DROP TABLE public.billing_consent_origins;
ALTER TABLE public.privacy_retention_policies DISABLE TRIGGER trg_privacy_retention_policies_append_only;
DELETE FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'aceite_termos';
ALTER TABLE public.privacy_retention_policies ENABLE TRIGGER trg_privacy_retention_policies_append_only;

SET LOCAL search_path TO DEFAULT;
