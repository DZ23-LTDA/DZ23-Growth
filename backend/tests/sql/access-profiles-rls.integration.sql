-- F1-C1: prova no banco real do isolamento dos perfis de acesso (20261201110000_access_profiles.sql).
-- Roda depois das migrações, como superusuário da conexão (dz23_test no CI, dz23_admin local);
-- cria dados sintéticos, troca para dz23_app e confere. Tudo numa transação desfeita no fim.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO public.tenants (id, slug, name, status) VALUES
  ('a1c10000-0000-4000-8000-000000000001', 'f1c1-prova-a', 'F1-C1 prova A', 'active'),
  ('b1c10000-0000-4000-8000-000000000001', 'f1c1-prova-b', 'F1-C1 prova B', 'active');
INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES
  ('a1c10000-0000-4000-8000-0000000000c1', 'a1c10000-0000-4000-8000-000000000001', 'f1c1-prova-a', 'F1-C1 prova A', 'active'),
  ('b1c10000-0000-4000-8000-0000000000c1', 'b1c10000-0000-4000-8000-000000000001', 'f1c1-prova-b', 'F1-C1 prova B', 'active');
INSERT INTO public.access_profiles (id, tenant_id, company_id, name, preset_key, is_system) VALUES
  ('a1c10000-0000-4000-8000-0000000000d1', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'Dono', 'dono', true),
  ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'Caixa da loja', NULL, false),
  ('b1c10000-0000-4000-8000-0000000000d1', 'b1c10000-0000-4000-8000-000000000001', 'b1c10000-0000-4000-8000-0000000000c1', 'Dono', 'dono', true);
INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES
  ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'pos', ARRAY['view', 'create']),
  ('b1c10000-0000-4000-8000-0000000000d1', 'b1c10000-0000-4000-8000-000000000001', 'b1c10000-0000-4000-8000-0000000000c1', 'pos', ARRAY['view']);
INSERT INTO public.access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES
  ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'bank_account', 'ba1');
INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES
  ('a1c10000-0000-4000-8000-0000000000e1', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'f1c1-operador-a', 'operator', 'active', 'a1c10000-0000-4000-8000-0000000000d2');

SET LOCAL ROLE dz23_app;

DO $f1c1_prova$
DECLARE
  seen bigint;
  state text;
BEGIN
  -- Sem escopo na transação: nada é visível (falha fechada).
  IF (SELECT pg_catalog.count(*) FROM public.access_profiles WHERE tenant_id LIKE '_1c10000-%') <> 0
     OR (SELECT pg_catalog.count(*) FROM public.access_profile_grants WHERE tenant_id LIKE '_1c10000-%') <> 0
     OR (SELECT pg_catalog.count(*) FROM public.access_profile_scopes WHERE tenant_id LIKE '_1c10000-%') <> 0 THEN
    RAISE EXCEPTION 'F1C1_PROVA_SEM_ESCOPO_VISIVEL';
  END IF;

  -- Escopo da empresa A: só os perfis, concessões e escopos da A.
  PERFORM pg_catalog.set_config('dz23.tenant_id', 'a1c10000-0000-4000-8000-000000000001', true);
  PERFORM pg_catalog.set_config('dz23.company_id', 'a1c10000-0000-4000-8000-0000000000c1', true);
  SELECT pg_catalog.count(*) INTO seen FROM public.access_profiles;
  IF seen <> 2 OR EXISTS (SELECT 1 FROM public.access_profiles WHERE tenant_id <> 'a1c10000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'F1C1_PROVA_A_VE_OUTRA_EMPRESA:%', seen;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.access_profile_grants) <> 1
     OR (SELECT pg_catalog.count(*) FROM public.access_profile_scopes) <> 1 THEN
    RAISE EXCEPTION 'F1C1_PROVA_A_FILHOS_FORA_DO_ESCOPO';
  END IF;

  -- Gravar perfil da B estando na A: recusa por RLS.
  BEGIN
    INSERT INTO public.access_profiles (tenant_id, company_id, name)
    VALUES ('b1c10000-0000-4000-8000-000000000001', 'b1c10000-0000-4000-8000-0000000000c1', 'Invasor');
    RAISE EXCEPTION 'F1C1_PROVA_GRAVOU_NA_OUTRA_EMPRESA';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Membro da A apontando para perfil da B: recusa pela FK composta.
  BEGIN
    UPDATE public.company_memberships SET access_profile_id = 'b1c10000-0000-4000-8000-0000000000d1'
    WHERE id = 'a1c10000-0000-4000-8000-0000000000e1';
    RAISE EXCEPTION 'F1C1_PROVA_MEMBRO_COM_PERFIL_DE_OUTRA_EMPRESA';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Preset do sistema não sai por DELETE; perfil próprio em uso também não (FK).
  DELETE FROM public.access_profiles WHERE id = 'a1c10000-0000-4000-8000-0000000000d1';
  IF NOT EXISTS (SELECT 1 FROM public.access_profiles WHERE id = 'a1c10000-0000-4000-8000-0000000000d1') THEN
    RAISE EXCEPTION 'F1C1_PROVA_PRESET_EXCLUIDO';
  END IF;
  BEGIN
    DELETE FROM public.access_profiles WHERE id = 'a1c10000-0000-4000-8000-0000000000d2';
    RAISE EXCEPTION 'F1C1_PROVA_PERFIL_EM_USO_EXCLUIDO';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Perfil pronto: concessão e escopo novos são recusados pela guarda da 20261201160000 (só o
  -- provisionamento grava em perfil pronto). Vale para o vocabulário válido.
  BEGIN
    INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions)
    VALUES ('a1c10000-0000-4000-8000-0000000000d1', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'sales', ARRAY['view']);
    RAISE EXCEPTION 'F1C1_PROVA_CONCESSAO_EM_PERFIL_PRONTO';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' THEN
      RAISE EXCEPTION 'F1C1_PROVA_PERFIL_PRONTO_MOTIVO_ERRADO:%', SQLERRM;
    END IF;
  END;
  BEGIN
    INSERT INTO public.access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id)
    VALUES ('a1c10000-0000-4000-8000-0000000000d1', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'bank_account', 'ba1');
    RAISE EXCEPTION 'F1C1_PROVA_ESCOPO_EM_PERFIL_PRONTO';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'ACCESS_PROFILE_SYSTEM_SCOPES_IMMUTABLE' THEN
      RAISE EXCEPTION 'F1C1_PROVA_PERFIL_PRONTO_ESCOPO_MOTIVO_ERRADO:%', SQLERRM;
    END IF;
  END;
  IF (SELECT pg_catalog.count(*) FROM public.access_profile_grants WHERE profile_id = 'a1c10000-0000-4000-8000-0000000000d1') <> 0 THEN
    RAISE EXCEPTION 'F1C1_PROVA_PERFIL_PRONTO_GANHOU_CONCESSAO';
  END IF;

  -- Recurso, ações e tipo de escopo fora do vocabulário: recusa pelo check. Grava no perfil
  -- PRÓPRIO (d2): em perfil pronto a guarda recusaria antes do check e a prova não provaria o check.
  FOREACH state IN ARRAY ARRAY['recurso', 'acoes_vazias', 'acao', 'escopo'] LOOP
    BEGIN
      IF state = 'recurso' THEN
        INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions)
        VALUES ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'foguete', ARRAY['view']);
      ELSIF state = 'acoes_vazias' THEN
        INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions)
        VALUES ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'sales', ARRAY[]::text[]);
      ELSIF state = 'acao' THEN
        INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions)
        VALUES ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'sales', ARRAY['view', 'voar']);
      ELSE
        INSERT INTO public.access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id)
        VALUES ('a1c10000-0000-4000-8000-0000000000d2', 'a1c10000-0000-4000-8000-000000000001', 'a1c10000-0000-4000-8000-0000000000c1', 'filial', 'x');
      END IF;
      RAISE EXCEPTION 'F1C1_PROVA_CHECK_ACEITOU:%', state;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  -- Tenant da A com a empresa da B: nada.
  PERFORM pg_catalog.set_config('dz23.company_id', 'b1c10000-0000-4000-8000-0000000000c1', true);
  IF (SELECT pg_catalog.count(*) FROM public.access_profiles) <> 0 THEN
    RAISE EXCEPTION 'F1C1_PROVA_EMPRESA_CRUZADA_VISIVEL';
  END IF;

  -- Escopo da B: só o perfil da B.
  PERFORM pg_catalog.set_config('dz23.tenant_id', 'b1c10000-0000-4000-8000-000000000001', true);
  IF (SELECT pg_catalog.count(*) FROM public.access_profiles) <> 1
     OR NOT EXISTS (SELECT 1 FROM public.access_profiles WHERE id = 'b1c10000-0000-4000-8000-0000000000d1') THEN
    RAISE EXCEPTION 'F1C1_PROVA_B_ESCOPO_ERRADO';
  END IF;

  RAISE NOTICE 'F1C1_PROVA_OK';
END
$f1c1_prova$;

ROLLBACK;
