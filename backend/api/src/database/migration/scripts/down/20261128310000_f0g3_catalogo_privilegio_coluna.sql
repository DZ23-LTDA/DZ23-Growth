-- Desfaz a 20261128310000_f0g3_catalogo_privilegio_coluna.sql (F0-G3, catálogo sem privilégio por coluna).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128310000_f0g3_catalogo_privilegio_coluna.sql  COMMIT;
-- Depois apague a linha 20261128310000_f0g3_catalogo_privilegio_coluna.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- A up só revogou INSERT/UPDATE/REFERENCES por coluna em plans/plan_features (que a linha de base nunca
-- deu) e conferiu o privilégio efetivo. Não criou objeto.
--
-- DOWN SEM EFEITO, de propósito: não há estrutura a desfazer, e devolver escrita por coluna que alguém
-- tivesse concedido fora das migrações seria inventar privilégio. Se o catálogo precisar voltar a ser
-- gravável pelo app, isso é o down da 20261128290000 (com a chave de segurança).
--
-- Não recusa por dado: não apaga nem altera dado.
-- O que se perde: nada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0g3_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0g3_down_role$;

SET LOCAL search_path TO DEFAULT;
