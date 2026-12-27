-- Reversão de 20270101001850_f7_envios_de_nota.sql (F7-FILA-EXTERNA): a fila volta a aceitar só os tipos da 001840. RECUSA antes de mudar qualquer coisa:
-- se não for dz23_migrator; se rodar fora de transação explícita; e se houver evento de nota gravado (o que não saiu se perderia).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7envnota_down$
DECLARE
  v_sends bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ENVNOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ENVNOTA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001850_f7_envios_de_nota.sql  depois  COMMIT;';
  END IF;
  -- Ninguém põe evento na fila entre a conta e a troca.
  LOCK TABLE public.outside_sends IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_sends FROM public.outside_sends WHERE kind LIKE 'nota\_%';
  IF v_sends > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ENVNOTA_DOWN_COM_DADOS:envios=%', v_sends
      USING HINT = 'Há eventos de nota gravados na fila; a reversão perderia pedidos e histórico.';
  END IF;

  -- No mesmo bloco da guarda: rodado comando a comando, a recusa não deixa o resto seguir sozinho.
  ALTER TABLE public.outside_sends DROP CONSTRAINT outside_sends_kind_check;
  ALTER TABLE public.outside_sends ADD CONSTRAINT outside_sends_kind_check CHECK (kind = ANY (ARRAY['cobranca_gerar'::text, 'cobranca_cancelar'::text, 'cobranca_reemitir'::text, 'cobranca_consultar'::text]));
END
$f7envnota_down$;

SET LOCAL search_path TO DEFAULT;
