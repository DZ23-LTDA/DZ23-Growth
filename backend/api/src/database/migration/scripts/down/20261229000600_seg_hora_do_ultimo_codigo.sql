-- Reversão manual da 20261229000600 (não roda no motor). Perde só a hora do último código; o passo usado continua.
-- Antes: volte o código da API para a versão anterior, que não lê a coluna.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $totp_last_used_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_TOTP_LAST_USED_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  -- A hora só decide pedido de revisão aberto: com um já respondido à espera, ela não pode sair.
  IF EXISTS (SELECT 1 FROM public.auth_second_factor_requests AS r JOIN public.user_totp AS t ON t.user_id = r.user_id
              WHERE r.status = 'open' AND r.created_at < t.last_used_at) THEN
    RAISE EXCEPTION 'DZ23_SEG_TOTP_LAST_USED_DOWN_DATA'
      USING HINT = 'Há pedido de revisão do segundo fator que a pessoa já respondeu com o código. Resolva os pedidos abertos antes.';
  END IF;
END
$totp_last_used_down$;

ALTER TABLE public.user_totp DROP COLUMN last_used_at;

SET LOCAL search_path TO DEFAULT;
