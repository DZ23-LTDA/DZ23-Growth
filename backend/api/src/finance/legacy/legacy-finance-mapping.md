# Financeiro antigo → razão (F3-C3)

Migração `20261203001000_f3_migra_financeiro_legado.sql`, função
`dz23_private.f3_sync_legacy_finance(inquilino, empresa)` (SECURITY DEFINER, dono e `EXECUTE` só
`dz23_migrator`). Copia de `workspace_records` sem apagar nada; o registro antigo ganha
`data.__migratedTo` (`fin_installments`, `fin_categories` ou `fin_cost_centers`). A C5 chama a mesma
função de novo antes do corte e grava o relatório com `dz23_private.f3_c3_write_report`.

## Ids

| O quê | Id |
|---|---|
| Parcela (`fin_installments`) | o **mesmo id** do registro `finance` |
| Categoria, centro de custo | o mesmo id do registro antigo |
| Categoria de despesa quando a antiga é usada nos dois lados (ou em nenhum) | `deterministic_uuid('dz23:f3:legacy-finance-category:v1', [inquilino, empresa, idAntigo, 'despesa'])` |
| Categoria só citada por nome | `…category:v1`, `[inquilino, empresa, 'nome', tipo, nome minúsculo]`, sob "Importadas (receitas/despesas)" (`[…, 'importadas', tipo]`) |
| Conta bancária citada | o mesmo id se for uuid livre ou já da empresa; senão `deterministic_uuid('dz23:f3:legacy-finance-bank-account:v1', [inquilino, empresa, textoAntigo])` |
| Título (`fin_documents`) | `deterministic_uuid('dz23:f3:legacy-finance-document:v1', [inquilino, empresa, grupo])`; grupo = `registro:<id>`, `venda:<venda>`, `comissao:<pagamento>` ou `pdv:<venda>:<índice>` |
| Baixa (`fin_settlements`) | `deterministic_uuid('dz23:f3:legacy-finance-settlement:v1', [inquilino, empresa, idDoRegistro])`, `source = 'migracao'`, `source_ref = idDoRegistro` |
| Linhas do razão | as mesmas de `ledger-postings.ts` (`dz23:fin-entry:v1`): `[título, 'documento', '0', '0']`, `[parcela, 'cancelamento', '0']`, `[baixa, 'baixa_principal', 'caixa', '0']` |

## `finance-categories` → `fin_categories`

| Antigo | Novo |
|---|---|
| `id` | `id` |
| `name` | `name` (já existe na mesma mãe → `"<nome> (importada)"`, com aviso) |
| uso nos títulos (`categoryId` ou `category` pelo nome) | `kind`: só a pagar → `despesa`; só a receber → `receita`; nos dois ou em nenhum → as duas (a de despesa `"<nome> (despesa)"`, com aviso) |
| — | `dre_group`: `receita_bruta` ou `despesas_operacionais`; `legacy_source = 'workspace'` |

## `finance-cost-centers` → `fin_cost_centers`

| Antigo | Novo |
|---|---|
| `id` | `id` (os escopos de centro dos perfis continuam valendo) |
| `name` | `name` (repetido → `"<nome> (2)"`, com aviso) |

## `finance` → `fin_documents` + `fin_allocations` + `fin_installments` (+ `fin_settlements`, `fin_ledger_entries`)

Formatos aceitos: o da tela antiga (`direction`, `customer`, `amount`, `dueAt`, `status`, `paidAt`,
`category`, `costCenter`…), o do adaptador de vendas da F2 (`amountCents`, `saleId`, `installment`,
`ownerId`), o da comissão (`payoutId`), o do PDV (`saleId`, `paymentIndex`, `paymentMethod`) e o da
**ferramenta de agente** (`recordType: 'receivable'|'payable'`, `customerId`, `customerName`,
`dueDate`, `status: 'pending'`).

| Antigo | Novo |
|---|---|
| `direction` `pagar`/`out` ou `recordType: 'payable'` | `direction = 'pagar'`; o resto → `'receber'` |
| `amountCents` (inteiro) ou `amount` (reais, número ou texto `1234,56`) | `amount_cents` (reais × 100, 2 casas) |
| `dueAt` / `dueDate` (dia ou instante ISO → dia em Brasília) | `fin_installments.due_date` |
| `competenceDate` (dia ou `AAAA-MM`) ou o vencimento | `fin_documents.competence_date` |
| `partyId`, `customerId` (agente) ou `clientId`, se for pessoa da empresa | `party_id` (não existe → sem pessoa, com aviso) |
| `origin` `venda`/`contrato` + `saleId` | `origin` preservada, `origin_ref = saleId`; parcelas da mesma venda num título só |
| `origin` `contrato` + `contractId` sem venda | `origin = 'contrato'`, `origin_ref = '<contrato>:<id do registro>'` |
| `origin` `comissao` + `payoutId` | `origin = 'comissao'`, `origin_ref = payoutId` |
| `origin` `pdv` + `saleId` + `paymentIndex` (ou o índice do efeito do PDV) | `origin = 'pdv'`, `origin_ref = '<venda>:<índice>'` |
| outra origem, ou origem sem referência | `origin = 'migracao'` |
| `categoryId` / `category` | rateio de uma linha (categoria do tipo da direção); sem categoria: venda/PDV/contrato → "Vendas de produtos", comissão → "Comissões de vendas", resto → "Importadas › Sem categoria" |
| `costCenterId` / `costCenter` | `cost_center_id` do rateio |
| `bankAccountId` | conta da baixa e `expected_bank_account_id`; sem conta: PDV dinheiro → caixa do PDV, PDV outro → conta do cartão, resto → conta padrão |
| `paymentMethod` | `payment_method` (as do PDV pelo mapa da C2; outra → nulo; na baixa, `outro`) |
| `ownerId` ou `created_by` | `owner_id` |
| `description` / `customer` / `customerName` / `supplier` | `description` |
| `notes` | `notes` (com "Importado do financeiro antigo (registro …)") |
| `status` `paga`/`paid`/`pago` | baixa de `paidAmountCents`/`paidAmount` (ou do total) em `paidAt` (sem data → `updated_at`, com aviso) |
| `paidAmount` > 0 e menor que o valor | baixa parcial (parcela `parcial`) |
| `status` `cancelada`/`cancelled` ou registro excluído sem pagamento | parcela `cancelada` (+ competência negativa); excluído → aviso |
| multa e juros | `0` (o financeiro antigo não cobrava encargos) |

Vínculos preenchidos: `sales_receivable_links.fin_installment_id`, `commission_payouts.fin_installment_id`
e `pos_finance_ledger_entries.fin_installment_id` = id do registro (o gatilho de cada tabela confere a origem).

## Não migrado (relatório `legacy_migration_reports`, `migration = '20261203001000'`)

`valor_ausente`, `valor_zero`, `valor_negativo`, `valor_nao_numerico`, `valor_grande_demais`,
`vencimento_ausente`, `vencimento_invalido`, `excluido_com_baixa` (excluído ou cancelado com pagamento),
`categoria_sistema_faltando`, `id_em_uso`, `titulo_ja_migrado`, `parcelas_demais`, `nome_ausente`
(categoria/centro), `empresa_inexistente` e `erro_banco` (derruba a migração). Avisos ficam na mesma lista
com `code = 'aviso'` e motivo `"Migrado, confira: …"`.
