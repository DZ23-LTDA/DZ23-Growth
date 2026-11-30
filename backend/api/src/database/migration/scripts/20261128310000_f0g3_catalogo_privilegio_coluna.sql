-- F0-G3 (auditoria DeepSeek flash da F0-G2, item a). Migração para a frente sobre a 20261128300000;
-- roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- A 20261128300000 conferia só o privilégio de TABELA (has_table_privilege). Um GRANT por COLUNA
-- (ex.: GRANT UPDATE (name) ON public.plans TO dz23_app) deixava o app escrever no catálogo sem a
-- conferência ver. A 290000 e a 300000 têm checksum fixo, então o reforço vem aqui:
--   1. REVOKE por coluna de INSERT, UPDATE e REFERENCES (os privilégios que existem por coluna,
--      além do SELECT), do dz23_app e de PUBLIC, em todas as colunas atuais das duas tabelas;
--   2. conferência final pelo privilégio EFETIVO, por coluna (has_any_column_privilege) e por
--      tabela (has_table_privilege), que também pega o que vier herdado de outro papel. Se sobrar
--      qualquer escrita, a migração falha e desfaz tudo; a leitura (SELECT) continua exigida.
--
-- lock_timeout curto: REVOKE pega trava; com fila de bloqueio, falha rápido em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0g3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0G3_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.plans') IS NULL OR pg_catalog.to_regclass('public.plan_features') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F0G3_PLAN_CATALOG_MISSING';
  END IF;
END
$f0g3_role$;

DO $f0g3_revoke$
DECLARE
  catalog_table text;
  column_name name;
BEGIN
  FOREACH catalog_table IN ARRAY ARRAY['public.plans', 'public.plan_features'] LOOP
    FOR column_name IN
      SELECT attribute.attname
        FROM pg_catalog.pg_attribute attribute
       WHERE attribute.attrelid = pg_catalog.to_regclass(catalog_table)
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
       ORDER BY attribute.attnum
    LOOP
      EXECUTE pg_catalog.format('REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE %s FROM dz23_app', column_name, column_name, column_name, catalog_table);
      EXECUTE pg_catalog.format('REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE %s FROM PUBLIC', column_name, column_name, column_name, catalog_table);
    END LOOP;
  END LOOP;
END
$f0g3_revoke$;

-- Conferência final pelo privilégio efetivo: coluna e tabela. Falha (e desfaz tudo) se sobrar escrita.
DO $f0g3_check$
DECLARE
  catalog_table text;
BEGIN
  FOREACH catalog_table IN ARRAY ARRAY['public.plans', 'public.plan_features'] LOOP
    IF pg_catalog.has_any_column_privilege('dz23_app', catalog_table, 'INSERT,UPDATE,REFERENCES')
       OR pg_catalog.has_table_privilege('dz23_app', catalog_table, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'DZ23_F0G3_PLAN_CATALOG_COLUMN_WRITABLE:%', catalog_table;
    END IF;
    IF NOT pg_catalog.has_table_privilege('dz23_app', catalog_table, 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F0G3_PLAN_CATALOG_NOT_READABLE';
    END IF;
  END LOOP;
END
$f0g3_check$;

SET LOCAL search_path TO DEFAULT;
