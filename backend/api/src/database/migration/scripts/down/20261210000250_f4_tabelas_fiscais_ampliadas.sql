-- Desfaz a 20261210000250_f4_tabelas_fiscais_ampliadas.sql (F4-B1). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000250_f4_tabelas_fiscais_ampliadas.sql  COMMIT;
-- Depois apague a linha 20261210000250_f4_tabelas_fiscais_ampliadas.sql de schema_migrations.
--
-- Perde: o histórico fiscal_reference_loads; as linhas dos 11 tipos novos (CFOP, CSTs, CSOSN, município IBGE,
-- UF, LC 116, TIPI, indOp), que não cabem no CHECK da F2 e se recarregam do manifesto versionado pelo script
-- importar-tabelas-fiscais; e `attributes` e `parent_code` das linhas que ficam (NCM, CEST, NBS, cClassTrib).
-- Os códigos da F2 continuam como estavam.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_tabelas_fiscais_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  -- Recusa quando há dado que se perderia: cargas registradas, linhas de tipo novo ou atributos/pai preenchidos.
  -- Tudo se recarrega do manifesto versionado; por isso a chave abaixo libera, na transação, quem sabe o que faz:
  --   SELECT set_config('dz23.allow_fiscal_reference_down_data_loss', 'on', true);
  IF COALESCE(pg_catalog.current_setting('dz23.allow_fiscal_reference_down_data_loss', true), '') <> 'on'
     AND (EXISTS (SELECT 1 FROM public.fiscal_reference_loads)
          OR EXISTS (SELECT 1 FROM public.fiscal_reference_codes
                      WHERE code_type NOT IN ('ncm', 'cest', 'nbs', 'cclasstrib') OR attributes <> '{}'::jsonb OR parent_code IS NOT NULL)) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_DOWN_HAS_ROWS'
      USING HINT = 'O down apaga o histórico de cargas e os tipos novos. Se for isso mesmo, ligue dz23.allow_fiscal_reference_down_data_loss na transação.';
  END IF;
END
$f4_tabelas_fiscais_down$;

DROP TABLE public.fiscal_reference_loads;
DROP FUNCTION dz23_private.fiscal_reference_loads_reject_mutation();

DELETE FROM public.fiscal_reference_codes WHERE code_type NOT IN ('ncm', 'cest', 'nbs', 'cclasstrib');

DROP INDEX public.idx_fiscal_reference_codes_type_parent;

ALTER TABLE public.fiscal_reference_codes
  DROP CONSTRAINT fiscal_reference_codes_attributes_check,
  DROP CONSTRAINT fiscal_reference_codes_parent_code_check,
  DROP CONSTRAINT fiscal_reference_codes_type_check,
  DROP CONSTRAINT fiscal_reference_codes_code_check;

ALTER TABLE public.fiscal_reference_codes
  DROP COLUMN attributes,
  DROP COLUMN parent_code;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib')),
  ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (
    (code_type = 'ncm' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'cest' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'nbs' AND code ~ '^[0-9]{9}$')
    OR (code_type = 'cclasstrib' AND code ~ '^[0-9]{6}$')
  );

SET LOCAL search_path TO DEFAULT;
