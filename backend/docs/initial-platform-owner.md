# Initial Platform Owner DZ23

## Objective

Provision the first `platform_owner` account for the DZ23 Admin Master without creating a public endpoint, hardcoding secrets, using Supabase Auth or versioning real credentials.

## Commands

Dry-run:

```bash
npm run platform:owner:create:dry-run
npm run platform:owner:verify:dry-run
```

Create:

```bash
npm run platform:owner:create
npm run platform:owner:verify
```

Production requires:

```bash
PLATFORM_OWNER_CREATE_CONFIRM=yes
```

## Required Environment

The command reads all sensitive and business values from environment variables:

```text
PLATFORM_OWNER_EMAIL
PLATFORM_OWNER_NAME
PLATFORM_OWNER_PASSWORD
PLATFORM_TENANT_NAME
PLATFORM_TENANT_SLUG
PLATFORM_COMPANY_NAME
PLATFORM_COMPANY_SLUG
```

No password, token or hash is stored in source code, docs or examples.

## Flow

`CreateInitialPlatformOwnerUseCase`:

1. validates command environment
2. normalizes e-mail
3. validates password with `DefaultPasswordHashPolicy`
4. creates or reuses the root tenant
5. creates or reuses the root company
6. creates or reuses the user
7. creates credential hash through `CredentialsService` and Argon2id
8. creates tenant membership as `platform_owner`
9. creates company membership as `platform_owner`
10. returns a safe summary without password or hash

## Idempotency

The command checks existing tenant slug, company slug, user e-mail, credential and memberships before writing.

Running it again must not duplicate:

- tenant
- company
- user
- credential
- tenant membership
- company membership

## Dry-Run

Dry-run validates the same input and returns what would be created, but uses in-memory repositories and does not persist anything.

## Security

- raw password is never printed
- password hash is never printed
- hash values are not included in command output
- production requires explicit confirmation
- invalid passwords return safe errors
- no public HTTP endpoint exists for this operation
- no Supabase Auth dependency is used

## Output

Successful output contains only:

- safe user id/e-mail/name/status
- tenant id/slug/name
- company id/slug/name
- created flags
- effective `platform_owner` membership summary

It never contains:

- password
- password hash
- tokens
- secrets
- headers

## Verification Command

After creating the initial owner, run:

```bash
npm run platform:owner:verify
```

Required verification env:

```text
PLATFORM_OWNER_EMAIL
PLATFORM_TENANT_SLUG
PLATFORM_COMPANY_SLUG
```

The verification command checks:

- user exists
- user is `active`
- tenant exists
- company exists
- company belongs to tenant
- tenant membership exists
- effective role is `platform_owner`
- platform permissions include `platform:admin` or `platform:read`
- active credential exists
- auth context can be built
- RBAC allows Admin Master access

Output masks the e-mail and never includes password, password hash, token or secrets.

## Conferência das chaves de acesso da administração master

A atualização de segurança do acesso (migração `20261229000100`) retira as chaves de acesso das contas que aceitaram convite, menos das
contas ativas da administração master: o painel só abre com chave de acesso. A migração anota cada uma dessas contas para conferência.

Ordem da publicação, tudo no mesmo dia:

1. Parar o servidor antigo e colocar o código novo no lugar, sem abrir ao público.
2. Rodar as migrações e subir o servidor novo.
3. Rodar o comando abaixo, no ambiente da API, e registrar uma decisão para cada conta. A publicação termina quando ele sai com código 0.

```bash
npm run platform:owner:access-review
```

A lista mostra cada conta anotada, mesmo que a pessoa já tenha deixado a administração master: as chaves com nome e datas, se há segundo
fator, a última decisão e se ainda está pendente. Código de saída: 0, nenhuma pendência; 2, ainda há conta sem decisão; 1, erro. Enquanto
houver pendência, a visão geral do painel mostra um aviso, sem dizer quais são as contas.

Confirme com a pessoa, por telefone ou pessoalmente, se as chaves são dela e registre uma decisão por conta:

```bash
npm run platform:owner:access-review -- --manter <id da conta> --operador "<nome>"
npm run platform:owner:access-review -- --encerrar <id da conta> --operador "<nome>"
```

`--manter` só registra a conferência. `--encerrar` derruba senha, chaves de acesso, segundo fator, chaves de API e sessões, com registro no
histórico e aviso por e-mail. A pessoa volta pela recuperação de senha, pelo Google ou, sem e-mail funcionando, por
`npm run platform:owner:upsert`; depois cadastra outra chave em Configurações, Segurança.

`platform:owner:upsert` exige os identificadores reais do inquilino e da empresa em que a conta já é da administração master:
`PLATFORM_TENANT_SLUG` e `PLATFORM_COMPANY_SLUG`. Com outros valores o comando recusa. Consulte-os antes de usar `--encerrar`, e rode
primeiro `npm run platform:owner:upsert:dry-run` para conferir as variáveis (a simulação não consulta o banco).

Se as migrações forem desfeitas, a conta que ficou sem decisão não é gravada como comprovada: ao aplicar de novo, ela volta para a
conferência ou, se a pessoa já não for da administração master, é tratada como as outras contas com convite. Nos dois casos ela continua
na lista até receber uma decisão.
