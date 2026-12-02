-- F2-FIX11: o registro de guarda da LGPD do titular (privacy_retention_records, F2-H3) aceita a fonte
-- `sales_contract`. Migração para a frente; roda na transação do motor, como dz23_migrator. Só troca 1
-- CHECK; não cria tabela, não mexe em privilégio, RLS nem gatilho, e não apaga nem altera dado.
--
-- Por quê: sales_contracts.terms (contratos recorrentes, D1; cópia da E3 com clienteNome e seções) guarda
-- o nome da pessoa. Na anonimização (H3), o contrato COM cobrança gerada prova uma obrigação (LGPD
-- art. 16, I; guarda fiscal e contábil de 5 anos, como vendas e títulos): nome e documento vão para o
-- registro de guarda (fonte sales_contract, source_id = id do contrato) e o texto do contrato fica com o
-- nome trocado pelo genérico. Contrato SEM cobrança não tem guarda: o repositório limpa o texto.
-- (A decisão e o custo estão no relatório da FIX11.)
--
-- ALTER TABLE ... DROP/ADD CONSTRAINT pega ACCESS EXCLUSIVE em privacy_retention_records (tabela pequena,
-- só a anonimização grava); o ADD confere as linhas existentes (todas têm uma das 2 fontes antigas).
-- lock_timeout curto: com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261202002800_f2_lgpd_contratos_guarda.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_contratos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.privacy_retention_records') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_DEPENDENCY_MISSING:%', 'privacy_retention_records (20261202001700)';
  END IF;
  IF pg_catalog.to_regclass('public.sales_contracts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_DEPENDENCY_MISSING:%', 'sales_contracts (20261202000800)';
  END IF;
END
$f2_lgpd_contratos_role$;

ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check,
  ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable', 'sales_contract'));

-- Conferência final: o CHECK novo existe com os 3 valores e o app continua só lendo e inserindo na
-- guarda (o registro de guarda não muda nem some). Se algo faltar, a migração falha e desfaz tudo.
DO $f2_lgpd_contratos_check$
DECLARE
  definition text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO definition
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.privacy_retention_records'::pg_catalog.regclass
     AND c.conname = 'privacy_retention_records_source_check' AND c.contype = 'c' AND c.convalidated;
  IF definition IS NULL
     OR pg_catalog.strpos(definition, '''sales_document''') = 0
     OR pg_catalog.strpos(definition, '''receivable''') = 0
     OR pg_catalog.strpos(definition, '''sales_contract''') = 0 THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_CHECK_MISSING';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.privacy_retention_records', 'UPDATE,DELETE,TRUNCATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.privacy_retention_records', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.privacy_retention_records', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_PRIVILEGE';
  END IF;
END
$f2_lgpd_contratos_check$;

SET LOCAL search_path TO DEFAULT;
