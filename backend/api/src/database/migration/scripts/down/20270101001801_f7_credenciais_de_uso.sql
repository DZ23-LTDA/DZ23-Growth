-- Reversão de 20270101001801_f7_credenciais_de_uso.sql (F7-LOTE-IA). RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar
-- fora de transação explícita; e se houver chave de sistema (a escolha da pessoa se perderia). Quem tem o segredo se refaz pela trilha.
-- No código anterior, modules:read conversa com a Sofia. Por isso a chave que conversa fica com modules:read, e a que só tinha modules:read,
-- sem conversar, o perde: voltar não pode dar a ninguém o que ele não tinha.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7lote1_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001801_f7_credenciais_de_uso.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. A política do migrador vê todas as empresas.
  LOCK TABLE public.developer_api_keys IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_rows FROM public.developer_api_keys WHERE usage_kind <> 'ia';
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_DOWN_COM_DADOS:chaves=%', v_rows
      USING HINT = 'Há chave criada para uso de sistema. Sem a coluna, a escolha se perde.';
  END IF;

DROP TRIGGER trg_developer_api_keys_guard ON public.developer_api_keys;
DROP FUNCTION dz23_private.developer_api_keys_guard();
UPDATE public.developer_api_keys SET permissions = permissions - 'modules:read'
 WHERE permissions @> '["modules:read"]'::jsonb AND NOT permissions @> '["sofia:message"]'::jsonb;
UPDATE public.developer_api_keys
   SET permissions = (permissions - 'sofia:message') || CASE WHEN permissions @> '["modules:read"]'::jsonb THEN '[]'::jsonb ELSE '["modules:read"]'::jsonb END
 WHERE permissions @> '["sofia:message"]'::jsonb;
ALTER TABLE public.developer_api_keys
  DROP CONSTRAINT developer_api_keys_usage_kind_check,
  DROP COLUMN usage_kind,
  DROP COLUMN secret_held_by;
END
$f7lote1_down$;

SET LOCAL search_path TO DEFAULT;
