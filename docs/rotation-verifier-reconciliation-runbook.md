# Runbook de reconciliação do `dz23_rotation_verifier`

## Objetivo e limite

Este runbook reconcilia o drift operacional em que a identidade
`dz23_rotation_verifier` existe, porém está com `NOLOGIN`. As migrations
`20260803090000_secret_rotation_attestations.sql` e
`20260809090000_rotation_verifier_stripe_evidence.sql` definem essa identidade
como uma conexão dedicada com `LOGIN`.

O procedimento é para um administrador de banco autorizado. Ele não altera
migrations, código de aplicação, grants, ownership, RLS, `search_path`, nem
memberships. Ele não registra, exibe ou transporta senha, connection string,
token, certificado ou outro segredo.

O estado continua `NOT_FULLY_VALIDATED` até que a prova de QA e a prova
pós-mudança do ambiente escolhido estejam registradas. Uma migração aplicada
não é prova de que uma credencial dedicada consegue conectar.

## Pré-condições administrativas

- Escolha **um ambiente por execução**: primeiro QA; produção somente numa
  janela administrativa aprovada, depois de QA passar.
- Use uma sessão administrativa de banco, nunca a identidade de aplicação,
  scheduler, migrator ou verifier.
- Registre somente ambiente, timestamp, revisão da aplicação, nomes lógicos de
  roles e resultados booleanos. Evidência privada pode referenciar o cofre por
  identificador, nunca por valor de segredo.
- Confirme que o secret store consegue guardar uma credencial dedicada para
  `ROTATION_VERIFIER_DATABASE_URL` sem imprimir seu valor nos logs de deploy
  ou nos relatórios.
- Preserve a separação atual: `dz23_app`, `dz23_scheduler`,
  `dz23_migrator` e `dz23_rotation_verifier` são quatro identidades
  distintas.

## Preflight somente leitura

Execute as consultas desta seção na sessão administrativa selecionada. Todas
são somente leitura. Salve o resultado sanitizado em evidência privada.

### 1. Identidade e atributos de role

```sql
SELECT
  rolname,
  rolcanlogin,
  rolsuper,
  rolcreaterole,
  rolcreatedb,
  rolreplication,
  rolbypassrls,
  rolinherit
FROM pg_roles
WHERE rolname IN (
  'dz23_app',
  'dz23_scheduler',
  'dz23_migrator',
  'dz23_rotation_verifier'
)
ORDER BY rolname;
```

O preflight precisa retornar exatamente quatro linhas. Para todas as quatro,
`rolsuper`, `rolcreaterole`, `rolcreatedb`, `rolreplication`,
`rolbypassrls` e `rolinherit` devem ser falsos. Antes da reconciliação,
somente o `rolcanlogin` do verifier pode estar falso; ele é o drift que esta
mudança trata.

### 2. Sem memberships cruzadas

```sql
SELECT
  member_role.rolname AS member_role,
  granted_role.rolname AS granted_role,
  membership.admin_option
FROM pg_auth_members AS membership
JOIN pg_roles AS member_role ON member_role.oid = membership.member
JOIN pg_roles AS granted_role ON granted_role.oid = membership.roleid
WHERE member_role.rolname IN (
  'dz23_app',
  'dz23_scheduler',
  'dz23_migrator',
  'dz23_rotation_verifier'
)
AND granted_role.rolname IN (
  'dz23_app',
  'dz23_scheduler',
  'dz23_migrator',
  'dz23_rotation_verifier'
)
ORDER BY member_role.rolname, granted_role.rolname, membership.admin_option;
```

O resultado deve ser vazio. Também confirme que app, scheduler e verifier não
são membros de `pg_read_all_data` nem de `pg_write_all_data`:

```sql
SELECT
  role_name,
  pg_has_role(role_name, 'pg_read_all_data', 'MEMBER') AS has_read_all,
  pg_has_role(role_name, 'pg_write_all_data', 'MEMBER') AS has_write_all
FROM unnest(ARRAY[
  'dz23_app',
  'dz23_scheduler',
  'dz23_rotation_verifier'
]) AS roles(role_name)
ORDER BY role_name;
```

Todos os booleanos devem ser falsos.

### 3. Snapshot completo de memberships do verifier

Faça este snapshot sanitizado antes de qualquer mudança. Ele enumera cada
membership direta em que o verifier é membro ou role concedida, inclusive
`admin_option`; não resuma por contagem nem omita roles fora do conjunto DZ23.

```sql
SELECT
  member_role.rolname AS member_role,
  granted_role.rolname AS granted_role,
  membership.admin_option
FROM pg_auth_members AS membership
JOIN pg_roles AS member_role ON member_role.oid = membership.member
JOIN pg_roles AS granted_role ON granted_role.oid = membership.roleid
WHERE member_role.rolname = 'dz23_rotation_verifier'
   OR granted_role.rolname = 'dz23_rotation_verifier'
ORDER BY member_role.rolname, granted_role.rolname, membership.admin_option;
```

O snapshot inicial deve ser vazio. Guarde a lista ordenada de triplas
`member_role`, `granted_role`, `admin_option` como evidência privada. Repita a
consulta após QA, após a mudança no ambiente aprovado e após qualquer rollback.
Em cada comparação, o snapshot precisa ser exatamente igual ao preflight; uma
role adicionada, removida ou mudança em `admin_option` falha fechado.

### 4. Privilégios efetivos do ledger

```sql
SELECT
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.secret_rotation_attestations',
    'SELECT'
  ) AS can_read_attestations,
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.secret_rotation_provider_verifications',
    'SELECT'
  ) AS can_read_verifications,
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.secret_rotation_provider_verifications',
    'INSERT'
  ) AS can_insert_verifications,
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.secret_rotation_provider_verifications',
    'UPDATE'
  ) AS can_update_verifications,
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.secret_rotation_provider_verifications',
    'DELETE'
  ) AS can_delete_verifications,
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.secret_rotation_provider_verifications',
    'TRUNCATE'
  ) AS can_truncate_verifications;
```

Esperado: leitura e inserção necessárias são verdadeiras; atualização, remoção
e truncate são falsos. Repita a mesma matriz para
`secret_rotation_provider_verification_components`.

### 5. Contrato exato de SELECT em `webhook_events`

A evidência Stripe autoriza somente sete colunas. Enumere **todas** as colunas
visíveis da tabela e compare o conjunto efetivo de SELECT com o conjunto
esperado; não aceite uma contagem igual nem uma amostra.

```sql
WITH expected_columns(column_name) AS (
  VALUES
    ('stripe_event_id'),
    ('event_type'),
    ('status'),
    ('payload_hash'),
    ('processed_at'),
    ('created_at'),
    ('deleted_at')
), actual_columns AS (
  SELECT attribute.attname AS column_name
  FROM pg_attribute AS attribute
  WHERE attribute.attrelid = 'public.webhook_events'::regclass
    AND attribute.attnum > 0
    AND NOT attribute.attisdropped
    AND has_column_privilege(
      'dz23_rotation_verifier',
      'public.webhook_events',
      attribute.attname,
      'SELECT'
    )
), expected_set AS (
  SELECT array_agg(column_name ORDER BY column_name) AS columns
  FROM expected_columns
), actual_set AS (
  SELECT array_agg(column_name ORDER BY column_name) AS columns
  FROM actual_columns
)
SELECT
  expected_set.columns AS expected_select_columns,
  COALESCE(actual_set.columns, ARRAY[]::text[]) AS actual_select_columns,
  expected_set.columns IS NOT DISTINCT FROM
    COALESCE(actual_set.columns, ARRAY[]::text[]) AS exact_select_columns,
  has_table_privilege(
    'dz23_rotation_verifier',
    'public.webhook_events',
    'SELECT'
  ) AS has_whole_table_select
FROM expected_set
CROSS JOIN actual_set;
```

O gate passa somente se `exact_select_columns` for verdadeiro e
`has_whole_table_select` for falso. Qualquer coluna adicional, falta de coluna,
coluna removida ou SELECT de tabela inteiro falha fechado.

### 6. Estado de migração e semântica do runner

Confirme pelo comando de status da aplicação, executado no artefato do ambiente
selecionado, que as duas migrations acima constam como aplicadas. Confirme
também que o runner recebe a configuração
`ROTATION_VERIFIER_DATABASE_URL` somente pelo secret store. Não copie o valor
para shell history, ticket, log, commit ou arquivo de evidência.

## Gate fail-closed

**Não prossiga** se qualquer uma das condições abaixo falhar:

1. faltam roles, há nomes duplicados ou o verifier é igual a app, scheduler ou
   migrator;
2. algum atributo administrativo ou `rolinherit` está habilitado;
3. existe membership cruzada, membership de leitura/escrita global ou
   `BYPASSRLS`;
4. o snapshot completo de memberships do verifier não está vazio;
5. os privilégios efetivos diferem da matriz do ledger ou o contrato exato de
   colunas de `webhook_events` falha;
6. as migrations de atestação e evidência não estão aplicadas;
7. não há secret store aprovado para a credencial exclusiva do verifier; ou
8. o ambiente não é QA na primeira execução ou a janela administrativa não foi
   aprovada para produção.

O operador registra `BLOCKED`, a razão e os booleanos sanitizados. Não
compensa um gate falho com `SET ROLE`, novo grant, mudança de owner,
membership, alteração de migration ou uso da URL de app/migrator.

## Mudança administrativa mínima

Depois de todos os gates passarem, o administrador habilita **somente**
`LOGIN` na role existente `dz23_rotation_verifier`.

Em seguida, o administrador cria ou substitui a credencial dedicada no cofre
aprovado e atualiza exclusivamente a referência de
`ROTATION_VERIFIER_DATABASE_URL` do ambiente em reconciliação. A credencial
não é compartilhada com app, scheduler nem migrator.

Esta etapa não deve:

- criar role;
- alterar ownership, grants, RLS ou `search_path`;
- conceder membership;
- habilitar superuser, CREATEROLE, CREATEDB, REPLICATION, BYPASSRLS ou INHERIT;
- editar migration já aplicada; ou
- reiniciar/deployar outro ambiente.

## Prova em QA

Faça a mudança primeiro em QA e registre o identificador sanitizado da mudança.

1. Repita todo o preflight e prove que apenas `rolcanlogin` do verifier
   mudou de falso para verdadeiro. O snapshot completo de memberships deve ser
   idêntico ao preflight, incluindo `member_role`, `granted_role` e
   `admin_option`.
2. A partir de um cliente controlado configurado pelo secret store, abra uma
   conexão exclusiva do verifier e execute:

   ```sql
   SELECT current_user, session_user;
   ```

   Ambos devem ser `dz23_rotation_verifier`. Não imprima a configuração de
   conexão.

3. No mesmo cliente, execute as consultas de privilégios e o contrato exato de
   webhook_events. A matriz deve permanecer idêntica: inserção somente onde a
   migration concede, sem UPDATE, DELETE ou TRUNCATE; as sete colunas SELECT
   devem corresponder exatamente e SELECT de tabela inteiro deve continuar falso.
4. Execute apenas a verificação de banco controlada que não chama provedor nem
   grava recibo. Os runners de provedor só podem ser usados com uma janela
   específica aprovada, atestação válida e evidência de retorno real.
5. Pare a conexão e rode o status de migration e o gate de produção sanitizado
   do artefato QA. Falha do verifier, segredo ausente ou qualquer diferença de
   privilégio deixa o resultado como `FAIL`.

A prova QA passa somente se todos os itens forem verdadeiros, não houver
membership cruzada e não houver escrita residual no ledger.

## Prova pós-mudança no ambiente aprovado

A produção pode repetir o procedimento apenas depois de QA aprovado e de uma
janela administrativa registrada. A evidência pós-mudança contém:

- ambiente, data/hora, revisão do artefato e operador;
- atributos de role e o snapshot completo de memberships, com igualdade exata
  ao preflight em member_role, granted_role e `admin_option`;
- resultado de `current_user` e `session_user` sem dados de conexão;
- matriz de privilégios e contrato exato de colunas antes e depois, sem
  alteração fora de `LOGIN`;
- resultado sanitizado do status de migration e do gate;
- identificação privada da credencial no cofre; e
- resultado de um único verifier controlado, quando houver autorização
  específica para ele.

Não declare a rotação de segredos concluída somente por esta reconciliação. A
identidade de banco pronta é um pré-requisito para a atestação, não substitui
prova de provedor, revogação de segredo antigo ou recibo assinado.

## Rollback declarado

Se QA ou pós-mudança falhar:

1. interrompa o verifier e a sessão controlada;
2. desabilite somente `LOGIN` da role verifier;
3. remova ou invalide apenas a referência da credencial dedicada no secret
   store; e
4. repita as consultas de atributos, privilégios, contrato exato de colunas e
   snapshot completo de memberships para confirmar que nenhum grant, membership,
   `admin_option` ou atributo administrativo mudou; o snapshot deve ser
   exatamente igual ao preflight.

O rollback restaura o estado `NOLOGIN` observado antes da reconciliação. Esse
estado é contido, mas permanece não conforme com o contrato do runtime; ele não
autoriza declarar o gate resolvido.

## Registro de conclusão

Registre cada execução com um dos estados abaixo:

| Estado        | Significado                                                              |
| ------------- | ------------------------------------------------------------------------ |
| `PASS_QA`     | QA provou identidade dedicada, isolamento e matriz de privilégios.       |
| `PASS_PROD`   | Ambiente aprovado repetiu a prova pós-mudança.                           |
| `BLOCKED`     | Um gate fail-closed impediu a mudança.                                   |
| `ROLLED_BACK` | A validação falhou e somente LOGIN/credencial dedicada foram revertidos. |

Uma execução em `PASS_QA` ainda deixa produção pendente. Sem
`PASS_PROD` verificável, o achado segue `PARCIAL / NOT_FULLY_VALIDATED`.
