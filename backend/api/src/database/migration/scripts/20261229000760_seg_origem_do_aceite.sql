-- De onde veio o aceite dos Termos de Uso e da Política de Privacidade na contratação. Migração para a frente, na transação do motor.
--
-- 1. billing_consent_origins: uma linha por sessão de contratação. O endereço é só HMAC com chave do servidor e o navegador é só a família,
--    a versão principal e o sistema; nem e-mail, nem nome, nem o texto do navegador. dz23_app só insere: a prova não se altera.
-- 2. Classe 22 `aceite_termos` na matriz de guarda, com os MESMOS valores de backend/api/src/privacy/retention/retention-policy.ts.
-- 3. billing_consent_origins_purge(): contratação não concluída sai em 90 dias; a do cliente fica enquanto a assinatura existir e
--    depois até o fim da classe 22. A API chama a limpeza a cada contratação nova, em lote pequeno.
--
-- A versão anterior da API continua funcionando (não conhece a tabela). Volta: scripts/down/20261229000760_seg_origem_do_aceite.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_aceite_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACEITE_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_aceite_role$;

CREATE TABLE public.billing_consent_origins (
    checkout_session_id text NOT NULL,
    terms_version text NOT NULL,
    privacy_version text NOT NULL,
    accepted_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone NOT NULL,
    ip_hmac text,
    browser text NOT NULL,
    CONSTRAINT billing_consent_origins_pkey PRIMARY KEY (checkout_session_id),
    CONSTRAINT billing_consent_origins_ip_check CHECK (ip_hmac IS NULL OR ip_hmac ~ '^[0-9a-f]{64}$'),
    CONSTRAINT billing_consent_origins_browser_check CHECK (pg_catalog.char_length(browser) BETWEEN 1 AND 60),
    CONSTRAINT billing_consent_origins_ids_check CHECK (
      pg_catalog.char_length(checkout_session_id) BETWEEN 1 AND 255
      AND pg_catalog.char_length(terms_version) BETWEEN 1 AND 40
      AND pg_catalog.char_length(privacy_version) BETWEEN 1 AND 40)
);
CREATE INDEX billing_consent_origins_received_idx ON public.billing_consent_origins (received_at);

ALTER TABLE public.billing_consent_origins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_consent_origins FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_consent_origins_app_insert ON public.billing_consent_origins FOR INSERT TO dz23_app
  WITH CHECK (checkout_session_id = pg_catalog.current_setting('dz23.checkout_session_id'::text, true));
CREATE POLICY billing_consent_origins_migrator ON public.billing_consent_origins TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.billing_consent_origins FROM PUBLIC;
REVOKE ALL ON TABLE public.billing_consent_origins FROM dz23_app;
GRANT INSERT ON TABLE public.billing_consent_origins TO dz23_app;

INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
VALUES
  ('aceite_termos', 22, 1, 'Origem do aceite dos Termos de Uso e da Política de Privacidade (contratação do DZ23)', 'fim_da_assinatura', 'fim_do_ano', 5, false, false, 'LGPD arts. 7º, V e VI, 8º, §2º, e 16, I; CC art. 206, §5º, I — origem do aceite (endereço só em HMAC, navegador resumido): enquanto a assinatura existir e até 31/12 do 5º ano depois do fim; contratação não concluída: 90 dias (proposta técnica, a validar)', 'eliminar', 'proposta_tecnica', true, 'migracao:20261229000760');

-- Devolve quantas linhas saíram. Não recebe nada de fora: o prazo vem da matriz e o dia, do relógio do banco (fuso de São Paulo).
CREATE FUNCTION public.billing_consent_origins_purge() RETURNS integer
    LANGUAGE sql VOLATILE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  WITH vencidos AS (
    SELECT origem.checkout_session_id
    FROM public.billing_consent_origins origem
    LEFT JOIN public.billing_onboarding_requests pedido
      ON pedido.checkout_session_id = origem.checkout_session_id AND pedido.tenant_id IS NOT NULL
    -- Nulo enquanto houver assinatura de pé (ou nenhuma gravada ainda): aí a origem do aceite fica.
    LEFT JOIN LATERAL (
      SELECT CASE WHEN pg_catalog.bool_and(s.canceled_at IS NOT NULL OR s.deleted_at IS NOT NULL)
        THEN (pg_catalog.max(COALESCE(s.canceled_at, s.deleted_at)) AT TIME ZONE 'America/Sao_Paulo')::date END AS dia
      FROM public.subscriptions s WHERE s.tenant_id = pedido.tenant_id
    ) encerramento ON true
    WHERE origem.received_at < pg_catalog.now() - interval '90 days'
      AND CASE
        WHEN pedido.id IS NULL THEN true
        WHEN encerramento.dia IS NULL THEN false
        ELSE dz23_private.privacy_retention_until('aceite_termos', encerramento.dia) < (pg_catalog.now() AT TIME ZONE 'America/Sao_Paulo')::date
      END
    ORDER BY origem.received_at
    LIMIT 200
  ), apagados AS (
    DELETE FROM public.billing_consent_origins alvo USING vencidos
    WHERE alvo.checkout_session_id = vencidos.checkout_session_id
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer FROM apagados
$function$;
REVOKE ALL ON FUNCTION public.billing_consent_origins_purge() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_consent_origins_purge() TO dz23_app;

DO $seg_aceite_check$
BEGIN
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.billing_consent_origins'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACEITE_RLS';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.billing_consent_origins', 'SELECT')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.billing_consent_origins', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.billing_consent_origins', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_SEG_ACEITE_GRANT';
  END IF;
  IF dz23_private.privacy_retention_until('aceite_termos', DATE '2026-12-01') IS DISTINCT FROM DATE '2031-12-31' THEN
    RAISE EXCEPTION 'DZ23_SEG_ACEITE_CHECK';
  END IF;
END
$seg_aceite_check$;

SET LOCAL search_path TO DEFAULT;
