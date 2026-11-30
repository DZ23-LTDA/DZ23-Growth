# Estoque por Business Unit — checkpoint 2026-09-06

## Baseline auditado

- `products` é o cadastro mestre canônico em `workspace_records`; identidade,
  descrição, preço, SKU e regras de catálogo continuam company-wide.
- `products.data.stock` era simultaneamente saldo exibido e projeção protegida
  pelo trigger `trg_product_stock_ledger`.
- `inventory_stock_movements` preservava o ledger empresarial, mas não possuía
  unidade nem RLS explícita.
- `/api/inventory` era o CRUD workspace legado; a UI usa
  `/api/inventory/movements`.
- Cadastro de produto, movimento manual, PDV e importação fiscal são os writers
  reais do agregado. PDV e fiscal continuam legados até checkpoints próprios.

## Modelo implementado

`inventory_stock_balances` é a fonte do saldo físico por
`tenant + company + businessUnit + product`. Um movimento manual de unidade
serializa pela chave idempotente qualificada pela unidade, bloqueia produto e
saldo unitário e persiste saldo unitário, agregado compatível e movimento na
mesma transação. O movimento guarda os pares anterior/resultante globais e
unitários.

Movimentos históricos permanecem com `business_unit_id IS NULL`; nenhum
backfill foi inventado. Empresa sem nenhuma Business Unit mantém a jornada
legada. Assim que existe uma unidade, sessão sem membership não recebe fallback:
produto projeta zero, lista não retorna movimentos e escrita é 403.

## Autorização e não inferência

- Unidade explícita passa novamente pelo RBAC backend.
- Omissão usa a única unidade efetiva; várias exigem escolha explícita.
- Listas usam a interseção JWT + membership ativa do `authContext`.
- Produto substitui o agregado pela soma somente das unidades permitidas.
- Patch direto de `stock` é bloqueado; mudanças precisam passar pelo ledger.
- `/api/inventory` genérico preserva registros sem unidade e filtra os demais
  pelo repositório canônico.

## Banco, rollback e Route Policy

Migration `20260906010000_inventory_business_unit_scope.sql` adiciona unidade e
saldos unitários ao ledger, FKs compostas, checks, índices, FORCE RLS e grants
mínimos. O down recusa rollback se já existir dado unitário. Colunas novas são
nullable e produtores legados continuam válidos.

Foram classificados `/api/products` (7 entradas), `/api/inventory` (7) e
`/api/inventory/movements` (3). Baseline runtime medido: **1.122 total / 53 com
policy / 1.069 sem policy**. O matcher agora prefere rota estática a parametrizada,
impedindo `movements` de ser interpretado como `:id`.

## Evidências

- 46/46 testes dirigidos e 25/25 no gate focal final.
- PostgreSQL 16 limpo: 177/177 migrations, zero pendentes.
- Teste HTTP/PostgreSQL real A/B: produto único, saldos 7/2, movimentos
  mutuamente invisíveis, forja read/write 403, agregado 9 e ledger 0→7→9.
- Typecheck backend/frontend, lint backend, build backend, OpenAPI 541 paths e
  validação de migrations verdes.
- Security Diff Scan: 12 arquivos de produção revisados e zero achados em
  `/tmp/codex-security-scans/dz23-codex-current/933948d5_inventory_20260906/report.md`.

## Limite honesto e próximo checkpoint

PDV e importação fiscal ainda escrevem movimentos legados sem unidade. Eles não
alteram saldos unitários nem são visíveis a sessão unit-scoped, mas venda no PDV
ainda não baixa o saldo exibido ao operador. O próximo checkpoint deve propagar
`businessUnitId` pelo núcleo transacional do PDV (caixa, venda,
cancelamento/estorno e efeitos de estoque), preservar dados legados e migrar
todas as rotas `/api/pos` para Route Policy explícita.
