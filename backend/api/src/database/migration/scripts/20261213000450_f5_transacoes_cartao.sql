-- F5-D4 (ADR-0008 §2.3 e §8; plano: Tarefa D4): transações de cartão do PDV (maquininha/TEF por porta). Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Só cria (nenhum dado existente muda).
--
-- 1. public.pos_card_transactions: uma linha por cobrança na maquininha, gravada ANTES de falar com o provedor (nunca há
--    cobrança sem registro) e resolvida depois (pendente → aprovada | negada | incerta; aprovada → cancelada).
--    - Chave idempotente do pedido única por empresa + impressão do pedido (mesma chave, outro corpo → 409 no serviço);
--      chave do desfazimento única por empresa; referência do provedor única por empresa e provedor.
--    - "Uma cobrança em andamento ou incerta por carrinho" (índice único parcial): nada de cobrar de novo antes da consulta.
--    - Dinheiro em centavos (bigint com CHECK); taxa contratada em ppm calculada pelo servidor (pos_settings.card_fee_ppm).
--    - NENHUM dado de cartão: só bandeira, NSU, autorização, parcelas, valor e os 4 últimos dígitos (CHECK de formato em cada
--      coluna e nenhuma sequência de 13 ou mais dígitos nos textos livres). FIX-F5-O2: o NSU também recusa número de cartão
--      (13–19 dígitos, bandeira 2–6, dígito de Luhn: dz23_private.f5_contains_card_number, a mesma regra do serviço).
--      FIX-F5-O3 (M1): o número FORMATADO (espaço, hífen, ponto, dois-pontos) também é recusado, e a mesma função vale na
--      referência do provedor, nos motivos, na bandeira e no carrinho.
--    - FIX-F5-O2: o pedido de desfazimento gravado (chave, impressão e motivo) não muda depois.
--    - Unidade e terminal são SEMPRE os do turno (gatilho de escopo); transições de estado e colunas imutáveis conferidas
--      pelo gatilho de guarda (até para o dono da tabela); nada é apagado (sem DELETE para o app e gatilho que recusa).
--    - RLS por empresa e unidade da sessão (como os turnos); o app tem SELECT, INSERT e UPDATE só nas colunas que mudam.
-- 2. FK composta da cobrança para a venda (a venda v2 da D3 liga a cobrança aprovada à venda; sale_id só é gravado uma vez),
--    sobre a chave pos_sales_tenant_company_id_key que já existe desde a F2-FIX17 (20261202003300; conferida abaixo).
--
-- Tamanho: só tabela nova (vazia) e os índices dela; nenhuma tabela existente ganha índice nem é reescrita.
-- lock_timeout curto: falha rápido em vez de parar a API. Reversão manual: scripts/down/20261213000450_f5_transacoes_cartao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5d4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.pos_terminals', 'public.pos_cash_registers', 'public.pos_sales', 'public.pos_settings'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_TEF_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'A migração 20261213000300 (PDV em centavos e terminais, F5-D1) precisa estar aplicada.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'pos_cash_registers_tenant_company_id_key'
                    AND conrelid = 'public.pos_cash_registers'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_DEPENDENCY_MISSING:%', 'pos_cash_registers_tenant_company_id_key';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'pos_sales_tenant_company_id_key' AND contype = 'u'
                    AND conrelid = 'public.pos_sales'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_DEPENDENCY_MISSING:%', 'pos_sales_tenant_company_id_key (F2-FIX17, 20261202003300)';
  END IF;
END
$f5d4_role$;

-- 1. Transações de cartão ---------------------------------------------------------------------------------------------
-- FIX-F5-O2: número de cartão (PAN) num texto — 13 a 19 dígitos, primeiro dígito 2 a 6 e dígito verificador de Luhn
-- (`isCardNumber` em pos/tef/card-terminal.port.ts). FIX-F5-O3b (R3), a MESMA regra de `containsCardNumber` (provada com um
-- corpus só, tests/fixtures/tef/cartao-corpus.SINTETICO.json, rodado contra as duas):
--   - todo hífen Unicode vira o hífen comum e todo espaço Unicode (tab, NEL, NBSP, U+180E, espaço fino, ideográfico, de
--     largura zero…) vira o espaço comum; espaços repetidos viram um (FIX-F5-O3c, B1; junção O4);
--   - CONTÍGUO: grupo de dígitos sem separador, de 13 a 19 dígitos, primeiro dígito 2–6 e Luhn → cartão; começando com 2, só
--     os 4 primeiros dígitos de 2221 a 2720 (faixa da série 2; carimbo "2026…" não é cartão — FIX-F5-O3c, B2);
--   - FORMATADO: a corrente é a maior sequência de grupos com o MESMO separador (espaço, ponto, dois-pontos, barra,
--     sublinhado, vírgula, hífen). FIX-F5-O3c (M1): dentro dela contam as JANELAS de grupos contíguos num formato de cartão —
--     4-6-5 e 4-6-4 sempre; 4-4-4-4 e 4-4-4-1..7 só quando os grupos logo fora da janela (se houver) NÃO têm 4 dígitos.
--     "4111 1111 1111 1111 12/28" e "150 4111 1111 1111 1111" são cartão; data ISO com hora, referência com traços, CNPJ e
--     chave de NF-e em grupos de 4 não são. FIX-F5-O4 (M2): o grupo de 4 que é o ANO de uma data dd[/.-]mm[/.-](19|20)aa
--     (dia 1–31, mês 1–12, o mesmo separador) não conta como "vizinho de 4": "13/12/2026 4111 1111 1111 1111" é cartão.
--   - Junção O5: um UUID (hexadecimal 8-4-4-4-12) vira uma letra antes de procurar: UUID nunca é cartão.
-- Usada nos CHECKs do nsu, da referência do provedor, do motivo da recusa e do desfazimento, da bandeira e do carrinho: o app
-- precisa de EXECUTE (CHECK roda com o papel de quem grava).
CREATE FUNCTION dz23_private.f5_contains_card_number(p_value text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $card$
DECLARE
  v_text text;
  v_match text[];
  v_candidates text[] := ARRAY[]::text[];
  v_chain text[] := ARRAY[]::text[];
  v_separator text := NULL;
  v_previous_digits text := NULL;
  v_previous_after text := NULL;
  v_before_previous_digits text := NULL;
  v_before_previous_after text := NULL;
  v_year boolean := false;
  v_previous_year boolean := false;
  v_years boolean[] := ARRAY[]::boolean[];
  v_count integer;
  v_digits text;
  v_sum integer;
  v_digit integer;
  v_length integer;
BEGIN
  -- Junção O4: todo hífen Unicode (U+00AD, U+2010–2015, U+2212) vira o hífen comum; NEL (U+0085) e U+180E viram espaço.
  v_text := pg_catalog.regexp_replace(p_value, '[\u00ad\u2010-\u2015\u2212]', '-', 'g');
  -- Junção O5 (pendência d): um UUID (hexadecimal 8-4-4-4-12, sem hexadecimal colado) nunca é cartão: vira a letra u.
  v_text := pg_catalog.regexp_replace(v_text, '(?<![0-9A-Fa-f])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![0-9A-Fa-f])', 'u', 'g');
  v_text := pg_catalog.regexp_replace(v_text, '[\t\n\v\f\r \u0085\u00a0\u1680\u180e\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]', ' ', 'g');
  v_text := pg_catalog.regexp_replace(v_text, ' {2,}', ' ', 'g');
  -- Um grupo de dígitos por vez, com o que vem depois dele até o próximo dígito (o separador, se for um). NULL no fim = fecha.
  FOR v_match IN
    SELECT groups.m FROM (
      SELECT found.m, found.n FROM pg_catalog.regexp_matches(v_text, '([0-9]+)([^0-9]*)', 'g') WITH ORDINALITY AS found(m, n)
      UNION ALL SELECT NULL::text[], 9223372036854775807) AS groups
     ORDER BY groups.n
  LOOP
    -- FIX-F5-O4 (M2): o grupo é o ano de uma data dd[/.-]mm[/.-](19|20)aa com os dois grupos antes dele? (CASE: o cast só
    -- roda em 1 ou 2 dígitos.)
    v_year := CASE
      WHEN v_match IS NULL OR v_before_previous_digits IS NULL OR v_previous_digits IS NULL THEN false
      WHEN v_match[1] !~ '^(19|20)[0-9]{2}$' OR v_before_previous_after !~ '^[/.-]$' OR v_previous_after IS DISTINCT FROM v_before_previous_after THEN false
      WHEN v_before_previous_digits !~ '^[0-9]{1,2}$' OR v_previous_digits !~ '^[0-9]{1,2}$' THEN false
      ELSE v_before_previous_digits::integer BETWEEN 1 AND 31 AND v_previous_digits::integer BETWEEN 1 AND 12
    END;
    IF v_match IS NOT NULL AND pg_catalog.char_length(v_match[1]) BETWEEN 13 AND 19 THEN
      v_candidates := v_candidates || v_match[1];
    END IF;
    IF v_match IS NULL OR v_previous_after IS NULL OR v_previous_after !~ '^[ .:/_,-]+$'
       OR (v_separator IS NOT NULL AND v_previous_after IS DISTINCT FROM v_separator) THEN
      -- Fecha a corrente: contam as janelas de grupos contíguos num formato de cartão (FIX-F5-O3c, M1).
      v_count := pg_catalog.cardinality(v_chain);
      FOR v_start IN 1 .. v_count LOOP
        -- 4-6-5 (Amex) e 4-6-4 (Diners): o grupo de 6 já as separa de uma sequência de grupos de 4.
        IF v_start + 2 <= v_count AND pg_catalog.char_length(v_chain[v_start]) = 4 AND pg_catalog.char_length(v_chain[v_start + 1]) = 6
           AND pg_catalog.char_length(v_chain[v_start + 2]) IN (4, 5) THEN
          v_candidates := v_candidates || (v_chain[v_start] || v_chain[v_start + 1] || v_chain[v_start + 2]);
        END IF;
        -- 4-4-4-4 e 4-4-4-1..7: só se os grupos logo fora da janela (se houver) NÃO têm 4 dígitos — o ano de uma data
        -- dd/mm/aaaa não conta como vizinho de 4 (FIX-F5-O4, M2).
        IF v_start + 3 <= v_count AND pg_catalog.char_length(v_chain[v_start]) = 4 AND pg_catalog.char_length(v_chain[v_start + 1]) = 4
           AND pg_catalog.char_length(v_chain[v_start + 2]) = 4 AND pg_catalog.char_length(v_chain[v_start + 3]) BETWEEN 1 AND 7
           AND (COALESCE(pg_catalog.char_length(v_chain[v_start - 1]), 0) <> 4 OR COALESCE(v_years[v_start - 1], false))
           AND (COALESCE(pg_catalog.char_length(v_chain[v_start + 4]), 0) <> 4 OR COALESCE(v_years[v_start + 4], false)) THEN
          v_candidates := v_candidates || (v_chain[v_start] || v_chain[v_start + 1] || v_chain[v_start + 2] || v_chain[v_start + 3]);
        END IF;
      END LOOP;
      EXIT WHEN v_match IS NULL;
      IF v_previous_after IS NOT NULL AND v_previous_after ~ '^[ .:/_,-]+$' THEN
        -- Outro separador: a nova corrente começa no grupo anterior.
        v_chain := ARRAY[v_previous_digits, v_match[1]];
        v_years := ARRAY[v_previous_year, v_year];
        v_separator := v_previous_after;
      ELSE
        v_chain := ARRAY[v_match[1]];
        v_years := ARRAY[v_year];
        v_separator := NULL;
      END IF;
    ELSE
      v_chain := v_chain || v_match[1];
      v_years := v_years || v_year;
      v_separator := v_previous_after;
    END IF;
    v_before_previous_digits := v_previous_digits;
    v_before_previous_after := v_previous_after;
    v_previous_digits := v_match[1];
    v_previous_after := v_match[2];
    v_previous_year := v_year;
  END LOOP;
  FOREACH v_digits IN ARRAY v_candidates LOOP
    v_length := pg_catalog.char_length(v_digits);
    IF v_digits ~ '^[2-6][0-9]{12,18}$'
       AND (pg_catalog.substr(v_digits, 1, 1) <> '2' OR (pg_catalog.substr(v_digits, 1, 4) COLLATE pg_catalog."C") BETWEEN '2221' AND '2720') THEN
      v_sum := 0;
      FOR v_position IN 0 .. v_length - 1 LOOP
        v_digit := pg_catalog.ascii(pg_catalog.substr(v_digits, v_length - v_position, 1)) - 48;
        IF v_position % 2 = 1 THEN
          v_digit := v_digit * 2;
          IF v_digit > 9 THEN
            v_digit := v_digit - 9;
          END IF;
        END IF;
        v_sum := v_sum + v_digit;
      END LOOP;
      IF v_sum % 10 = 0 THEN
        RETURN true;
      END IF;
    END IF;
  END LOOP;
  RETURN false;
END;
$card$;
ALTER FUNCTION dz23_private.f5_contains_card_number(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_contains_card_number(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f5_contains_card_number(text) TO dz23_app;

CREATE TABLE public.pos_card_transactions (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    terminal_id uuid NOT NULL,
    register_id uuid NOT NULL,
    cart_ref text NOT NULL,
    provider text NOT NULL,
    provider_ref text,
    method text NOT NULL,
    installments integer DEFAULT 1 NOT NULL,
    amount_cents bigint NOT NULL,
    status text DEFAULT 'pendente'::text NOT NULL,
    pending_operation text DEFAULT 'autorizacao'::text,
    brand text,
    nsu text,
    authorization_code text,
    card_last4 text,
    decline_reason text,
    fee_ppm integer,
    fee_cents bigint,
    sale_id uuid,
    confirmed_at timestamp with time zone,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    cancel_idempotency_key text,
    cancel_fingerprint text,
    cancel_reason text,
    uncertain_since timestamp with time zone,
    next_check_at timestamp with time zone,
    check_attempts integer DEFAULT 0 NOT NULL,
    alerted_at timestamp with time zone,
    resolved_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT pos_card_transactions_pkey PRIMARY KEY (id),
    CONSTRAINT pos_card_transactions_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT pos_card_transactions_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT pos_card_transactions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_card_transactions_cart_ref_check CHECK ((cart_ref ~ '^[A-Za-z0-9._:-]{8,100}$'::text) AND (cart_ref !~ '[0-9]{13,}'::text)
      AND NOT dz23_private.f5_contains_card_number(cart_ref)),
    CONSTRAINT pos_card_transactions_provider_check CHECK (provider ~ '^[a-z0-9_-]{1,40}$'::text),
    CONSTRAINT pos_card_transactions_provider_ref_check CHECK ((provider_ref IS NULL) OR ((provider_ref ~ '^[A-Za-z0-9._:-]{1,100}$'::text)
      AND NOT dz23_private.f5_contains_card_number(provider_ref))),
    CONSTRAINT pos_card_transactions_method_check CHECK ((method = ANY (ARRAY['debito'::text, 'credito'::text]))),
    CONSTRAINT pos_card_transactions_installments_check CHECK ((installments BETWEEN 1 AND 12) AND ((method = 'credito'::text) OR (installments = 1))),
    CONSTRAINT pos_card_transactions_amount_check CHECK ((amount_cents > 0) AND (amount_cents <= '99999999999999'::bigint)),
    CONSTRAINT pos_card_transactions_status_check CHECK ((status = ANY (ARRAY['pendente'::text, 'aprovada'::text, 'negada'::text, 'cancelada'::text, 'incerta'::text]))),
    CONSTRAINT pos_card_transactions_pending_operation_check CHECK (
      ((pending_operation IS NULL) OR (pending_operation = ANY (ARRAY['autorizacao'::text, 'cancelamento'::text])))
      AND ((status <> 'pendente'::text) OR (pending_operation = 'autorizacao'::text))
      AND ((status <> 'incerta'::text) OR (pending_operation IS NOT NULL))
      AND ((status <> ALL (ARRAY['negada'::text, 'cancelada'::text])) OR (pending_operation IS NULL))
      AND ((status <> 'aprovada'::text) OR (pending_operation IS NULL) OR (pending_operation = 'cancelamento'::text))),
    CONSTRAINT pos_card_transactions_brand_check CHECK ((brand IS NULL) OR ((brand ~ '^[A-Z0-9 ]{1,30}$'::text) AND (brand !~ '[0-9]{13,}'::text)
      AND NOT dz23_private.f5_contains_card_number(brand))),
    CONSTRAINT pos_card_transactions_nsu_check CHECK ((nsu IS NULL) OR ((nsu ~ '^[0-9A-Za-z]{1,20}$'::text) AND NOT dz23_private.f5_contains_card_number(nsu))),
    CONSTRAINT pos_card_transactions_authorization_code_check CHECK ((authorization_code IS NULL) OR (authorization_code ~ '^[0-9A-Za-z]{1,12}$'::text)),
    CONSTRAINT pos_card_transactions_card_last4_check CHECK ((card_last4 IS NULL) OR (card_last4 ~ '^[0-9]{4}$'::text)),
    CONSTRAINT pos_card_transactions_approved_check CHECK ((status <> 'aprovada'::text) OR ((nsu IS NOT NULL) AND (authorization_code IS NOT NULL) AND (provider_ref IS NOT NULL))),
    CONSTRAINT pos_card_transactions_decline_reason_check CHECK ((decline_reason IS NULL)
      OR ((pg_catalog.char_length(pg_catalog.btrim(decline_reason)) BETWEEN 1 AND 300) AND (decline_reason !~ '[0-9]{13,}'::text)
        AND NOT dz23_private.f5_contains_card_number(decline_reason))),
    CONSTRAINT pos_card_transactions_fee_check CHECK (((fee_ppm IS NULL) = (fee_cents IS NULL)) AND ((fee_ppm IS NULL) OR (fee_ppm BETWEEN 0 AND 1000000))
      AND ((fee_cents IS NULL) OR ((fee_cents >= 0) AND (fee_cents <= amount_cents)))),
    CONSTRAINT pos_card_transactions_sale_check CHECK ((sale_id IS NULL) OR (status = ANY (ARRAY['aprovada'::text, 'cancelada'::text, 'incerta'::text]))),
    CONSTRAINT pos_card_transactions_idempotency_check CHECK ((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT pos_card_transactions_cancel_check CHECK (
      (((cancel_idempotency_key IS NULL) AND (cancel_fingerprint IS NULL) AND (cancel_reason IS NULL))
        OR ((pg_catalog.char_length(cancel_idempotency_key) BETWEEN 16 AND 128) AND (cancel_fingerprint ~ '^[0-9a-f]{64}$'::text)
            AND (pg_catalog.char_length(pg_catalog.btrim(cancel_reason)) BETWEEN 10 AND 500) AND (cancel_reason !~ '[0-9]{13,}'::text)
        AND NOT dz23_private.f5_contains_card_number(cancel_reason)))
      AND ((pending_operation IS DISTINCT FROM 'cancelamento'::text) OR (cancel_idempotency_key IS NOT NULL))),
    CONSTRAINT pos_card_transactions_check_attempts_check CHECK ((check_attempts >= 0) AND (version >= 1)),
    CONSTRAINT pos_card_transactions_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT pos_card_transactions_terminal_fkey FOREIGN KEY (tenant_id, company_id, terminal_id)
      REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT pos_card_transactions_register_fkey FOREIGN KEY (tenant_id, company_id, register_id)
      REFERENCES public.pos_cash_registers (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT pos_card_transactions_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id)
      REFERENCES public.pos_sales (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.pos_card_transactions IS
  'F5-D4 (ADR-0008 §2.3): cobrança no cartão pela maquininha/TEF, gravada ANTES de falar com o provedor (nunca há cobrança sem registro). pendente → aprovada | negada | incerta; aprovada → cancelada. incerta = sem resposta depois de enviar: consultada (rotina reconsulta-tef) antes de qualquer nova tentativa. Nenhum dado de cartão além de bandeira, NSU, autorização, parcelas, valor e 4 últimos dígitos. Nunca apagada.';
COMMENT ON COLUMN public.pos_card_transactions.register_id IS 'Turno (pos_cash_registers) em que a cobrança foi feita; "só os seus" pelo dono do turno.';
COMMENT ON COLUMN public.pos_card_transactions.cart_ref IS 'Carrinho da tela: uma cobrança em andamento ou incerta por carrinho (pos_card_transactions_cart_open_key).';
COMMENT ON COLUMN public.pos_card_transactions.fee_ppm IS 'Taxa contratada (pos_settings.card_fee_ppm) em partes por milhão, gravada na aprovação; fee_cents calculado pelo servidor (NBR 5891).';

CREATE UNIQUE INDEX pos_card_transactions_cart_open_key ON public.pos_card_transactions USING btree (tenant_id, company_id, register_id, cart_ref)
  WHERE (status = ANY (ARRAY['pendente'::text, 'incerta'::text]));
CREATE UNIQUE INDEX pos_card_transactions_cancel_key ON public.pos_card_transactions USING btree (tenant_id, company_id, cancel_idempotency_key)
  WHERE (cancel_idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX pos_card_transactions_provider_ref_key ON public.pos_card_transactions USING btree (tenant_id, company_id, provider, provider_ref)
  WHERE (provider_ref IS NOT NULL);
CREATE INDEX pos_card_transactions_due_idx ON public.pos_card_transactions USING btree (tenant_id, company_id, next_check_at, id)
  WHERE (status = ANY (ARRAY['pendente'::text, 'incerta'::text]));
CREATE INDEX pos_card_transactions_register_idx ON public.pos_card_transactions USING btree (tenant_id, company_id, register_id, created_at, id);
CREATE INDEX pos_card_transactions_recent_idx ON public.pos_card_transactions USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX pos_card_transactions_sale_idx ON public.pos_card_transactions USING btree (tenant_id, company_id, sale_id) WHERE (sale_id IS NOT NULL);

-- Na inserção: nasce pendente, na unidade e no terminal do TURNO (quem grava não escolhe); turno invisível → recusa.
CREATE FUNCTION dz23_private.f5_pos_card_transactions_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $scope$
DECLARE
  v_unit uuid;
  v_terminal uuid;
BEGIN
  SELECT register.business_unit_id, register.terminal_id INTO v_unit, v_terminal
    FROM public.pos_cash_registers AS register
   WHERE register.tenant_id = NEW.tenant_id AND register.company_id = NEW.company_id AND register.id = NEW.register_id
     AND register.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POS_TEF_SHIFT_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_POS_TEF_SHIFT_NOT_FOUND',
      DETAIL = 'O turno não existe nesta empresa (ou é de uma unidade fora do seu acesso).';
  END IF;
  IF v_terminal IS DISTINCT FROM NEW.terminal_id THEN
    RAISE EXCEPTION 'POS_TEF_TERMINAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_POS_TEF_TERMINAL_MISMATCH',
      DETAIL = 'A cobrança precisa ser do terminal em que o turno foi aberto.';
  END IF;
  IF NEW.status <> 'pendente' OR NEW.pending_operation IS DISTINCT FROM 'autorizacao' OR NEW.version <> 1 OR NEW.check_attempts <> 0
     OR NEW.provider_ref IS NOT NULL OR NEW.nsu IS NOT NULL OR NEW.authorization_code IS NOT NULL OR NEW.sale_id IS NOT NULL
     OR NEW.cancel_idempotency_key IS NOT NULL OR NEW.confirmed_at IS NOT NULL OR NEW.resolved_at IS NOT NULL THEN
    RAISE EXCEPTION 'POS_TEF_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_TEF_TRANSITION_INVALID',
      DETAIL = 'Toda cobrança nasce pendente, sem resultado, antes de falar com a maquininha.';
  END IF;
  NEW.business_unit_id := v_unit;
  NEW.created_at := pg_catalog.now();
  NEW.updated_at := NEW.created_at;
  RETURN NEW;
END;
$scope$;
ALTER FUNCTION dz23_private.f5_pos_card_transactions_scope() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_card_transactions_scope() FROM PUBLIC;

-- Na alteração: colunas imutáveis, resultado da maquininha gravado uma vez, transições válidas, estados finais congelados.
CREATE FUNCTION dz23_private.f5_pos_card_transactions_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
     OR NEW.register_id IS DISTINCT FROM OLD.register_id OR NEW.cart_ref IS DISTINCT FROM OLD.cart_ref OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.method IS DISTINCT FROM OLD.method OR NEW.installments IS DISTINCT FROM OLD.installments OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.provider_ref IS NOT NULL AND NEW.provider_ref IS DISTINCT FROM OLD.provider_ref)
     OR (OLD.nsu IS NOT NULL AND NEW.nsu IS DISTINCT FROM OLD.nsu)
     OR (OLD.authorization_code IS NOT NULL AND NEW.authorization_code IS DISTINCT FROM OLD.authorization_code)
     OR (OLD.card_last4 IS NOT NULL AND NEW.card_last4 IS DISTINCT FROM OLD.card_last4)
     OR (OLD.brand IS NOT NULL AND NEW.brand IS DISTINCT FROM OLD.brand)
     OR (OLD.sale_id IS NOT NULL AND NEW.sale_id IS DISTINCT FROM OLD.sale_id)
     OR (OLD.fee_ppm IS NOT NULL AND (NEW.fee_ppm IS DISTINCT FROM OLD.fee_ppm OR NEW.fee_cents IS DISTINCT FROM OLD.fee_cents))
     OR (OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at)
     -- FIX-F5-O2: o pedido de desfazimento gravado (chave, impressão e motivo) não muda.
     OR (OLD.cancel_idempotency_key IS NOT NULL AND (NEW.cancel_idempotency_key IS DISTINCT FROM OLD.cancel_idempotency_key
         OR NEW.cancel_fingerprint IS DISTINCT FROM OLD.cancel_fingerprint OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason)) THEN
    RAISE EXCEPTION 'POS_TEF_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_TEF_IMMUTABLE',
      DETAIL = 'Dados do pedido e o resultado gravado da maquininha não mudam.';
  END IF;
  IF OLD.status IN ('negada', 'cancelada')
     OR NOT ((OLD.status = 'pendente' AND NEW.status IN ('pendente', 'aprovada', 'negada', 'incerta', 'cancelada'))
          OR (OLD.status = 'incerta' AND NEW.status IN ('incerta', 'pendente', 'aprovada', 'negada', 'cancelada'))
          OR (OLD.status = 'aprovada' AND NEW.status IN ('aprovada', 'incerta', 'cancelada')))
     OR (OLD.status = 'aprovada' AND NEW.status = 'incerta' AND NEW.pending_operation IS DISTINCT FROM 'cancelamento')
     OR (OLD.status = 'incerta' AND OLD.pending_operation = 'cancelamento' AND NEW.status IN ('pendente', 'negada'))
     OR (NEW.version <> OLD.version + 1) THEN
    RAISE EXCEPTION 'POS_TEF_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_TEF_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Transição de %s para %s não permitida (ou versão fora de sequência).', OLD.status, NEW.status);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_pos_card_transactions_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_card_transactions_guard() FROM PUBLIC;

-- Nada é apagado: registro de dinheiro (recusa até do dono da tabela).
CREATE FUNCTION dz23_private.f5_pos_card_transactions_no_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'POS_TEF_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_POS_TEF_NO_DELETE',
    DETAIL = 'Cobrança no cartão é registro de dinheiro: nunca é apagada (desfaz-se pela maquininha).';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_pos_card_transactions_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_card_transactions_no_delete() FROM PUBLIC;

CREATE TRIGGER trg_pos_card_transactions_scope BEFORE INSERT ON public.pos_card_transactions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_card_transactions_scope();
CREATE TRIGGER trg_pos_card_transactions_guard BEFORE UPDATE ON public.pos_card_transactions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_card_transactions_guard();
CREATE TRIGGER trg_pos_card_transactions_no_delete BEFORE DELETE ON public.pos_card_transactions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_card_transactions_no_delete();

ALTER TABLE public.pos_card_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_card_transactions FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_card_transactions_app_select ON public.pos_card_transactions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_card_transactions_app_insert ON public.pos_card_transactions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_card_transactions_app_update ON public.pos_card_transactions FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_card_transactions_migrator ON public.pos_card_transactions TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT
-- mínimo. Sem DELETE; UPDATE só nas colunas que o serviço muda (o resto é imutável também pelo gatilho).
REVOKE ALL ON TABLE public.pos_card_transactions FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_card_transactions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_card_transactions TO dz23_app;
GRANT UPDATE (status, pending_operation, provider_ref, brand, nsu, authorization_code, card_last4, decline_reason, fee_ppm, fee_cents, sale_id,
  confirmed_at, cancel_idempotency_key, cancel_fingerprint, cancel_reason, uncertain_since, next_check_at, check_attempts, alerted_at, resolved_at,
  version, updated_by) ON TABLE public.pos_card_transactions TO dz23_app;

-- 2. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f5d4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_privilege text;
  v_column text;
  v_name text;
  v_function pg_catalog.regprocedure;
  v_trigger text;
  v_bad bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.pos_card_transactions'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_RLS_MISSING:pos_card_transactions';
  END IF;
  SELECT pg_catalog.count(*) INTO v_bad FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.pos_card_transactions'::pg_catalog.regclass;
  IF v_bad <> 4 THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_POLICY_MISSING:pos_card_transactions:%', v_bad;
  END IF;

  -- Privilégios: sem DELETE/TRUNCATE para ninguém da aplicação; outros papéis sem nada; o app só com o mínimo.
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    -- Um privilégio por chamada (lista separada por vírgula responde "algum deles", FIX-O9).
    FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.pos_card_transactions', v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_TEF_PRIVILEGE:%:%', v_role, v_privilege;
      END IF;
    END LOOP;
    IF v_role <> 'dz23_app' THEN
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
        IF pg_catalog.has_any_column_privilege(v_role, 'public.pos_card_transactions', v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_TEF_PRIVILEGE:%:%', v_role, v_privilege;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.pos_card_transactions', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.pos_card_transactions', 'INSERT')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.pos_card_transactions', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'business_unit_id', 'terminal_id', 'register_id', 'cart_ref', 'provider', 'method',
    'installments', 'amount_cents', 'idempotency_key', 'request_fingerprint', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.pos_card_transactions', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_TEF_PRIVILEGE:dz23_app:pos_card_transactions.%', v_column;
    END IF;
  END LOOP;

  FOREACH v_trigger IN ARRAY ARRAY['trg_pos_card_transactions_scope', 'trg_pos_card_transactions_guard', 'trg_pos_card_transactions_no_delete'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = 'public.pos_card_transactions'::pg_catalog.regclass AND t.tgname = v_trigger
                      AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_TEF_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f5_pos_card_transactions_scope()', 'dz23_private.f5_pos_card_transactions_guard()', 'dz23_private.f5_pos_card_transactions_no_delete()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_TEF_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_TEF_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  -- FIX-F5-O2: a função do CHECK do nsu — dono dz23_migrator, search_path fixo, SECURITY INVOKER, imutável e EXECUTE só
  -- para o dono e o dz23_app.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f5_contains_card_number(text)'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.provolatile = 'i' AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
                        WHERE acl.grantee <> p.proowner AND acl.grantee <> (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app')))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_contains_card_number(text)', 'EXECUTE')
     OR dz23_private.f5_contains_card_number('4111111111111111') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('4111-1111-1111-1111') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('4111 1111 1111 1111') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('pedido:20261213:4111.1111.1111.1111') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('4111 1111 1111 1111 12/28') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('4111  1111 1111 1111') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('13/12/2026 4111 1111 1111 1111') IS NOT TRUE
     OR dz23_private.f5_contains_card_number('13/12/2026 3526 1211 2223 3300 0181 5500 1000 0000 0000 0000 0000') IS NOT FALSE
     OR dz23_private.f5_contains_card_number('3526 1211 2223 3300 0181 5500 1000 0000 0000 0000 0000') IS NOT FALSE
     OR dz23_private.f5_contains_card_number('20261213103025') IS NOT FALSE
     OR dz23_private.f5_contains_card_number('1765584000000') IS NOT FALSE
     OR dz23_private.f5_contains_card_number('Recusado em 13/12/2026 às 12:30:45') IS NOT FALSE THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_FUNCTION_UNSAFE:%', 'dz23_private.f5_contains_card_number(text)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'pos_card_transactions_cart_open_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'pos_card_transactions_sale_fkey' AND contype = 'f') THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_INDEX_MISSING';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5d4_check$;

SET LOCAL search_path TO DEFAULT;
