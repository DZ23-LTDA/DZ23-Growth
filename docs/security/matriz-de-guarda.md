# Matriz de guarda por classe documental (Plano Mestre V3.1 §18.15)

- **Situação:** proposta técnica (09/12/2026, F3-PRE). **Não é parecer jurídico nem contábil.** Todo prazo marcado
  "a validar" depende de contador e advogado (PEND-07 em `PENDENCIAS.md`). Nenhum número foi inventado: onde a fonte
  não foi conferida, o prazo fica em aberto.
- **Base de código:** HEAD `89ae438c`.
- **Por que existe:** o Plano §18.15 proíbe "um prazo genérico de 5 ou 10 anos a todos os dados". Hoje a LGPD do
  titular (F2-H3 e F3-H1) aplica **31/12 do 5º ano depois do fato** a tudo o que guarda.

## 1. Como está hoje

| Onde | O que faz | Arquivo:linha |
|---|---|---|
| Constante única | `FISCAL_RETENTION_YEARS = 5`, comentada como "CTN art. 173 e 195, parágrafo único" | `backend/api/src/privacy/subject-requests/subject-requests.types.ts:28-29` |
| Base legal gravada | texto fixo "LGPD art. 16, I — guarda para cumprimento de obrigação legal ou regulatória (fiscal e contábil, 5 anos)" | `subject-requests.types.ts:31` |
| Cálculo no TS | `ano do documento + 5` → `AAAA-12-31` | `backend/api/src/privacy/subject-requests/party-anonymizer.ts:96-101`; aplicado a venda, recebível, contrato, título, linha de extrato e mandato Pix (`:153-178`) |
| Cálculo no SQL (financeiro) | `make_date(ano + 5, 12, 31)` em títulos e mandatos Pix | `backend/api/src/database/migration/scripts/20261203001700_f3_lgpd_financeiro.sql:310-313`, `:368` |
| Cálculo no SQL (DDA) | o mesmo, pelo vencimento/decisão | `20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql:273`, `:289` |
| Quando é calculado | **só na anonimização** de um titular; dado de quem não pediu nada não tem `retention_until` | `party-anonymizer.ts:150-185` |
| Fim da guarda | **nada é eliminado** quando `retention_until` passa: não há rotina de expurgo | busca por rotina de expurgo: nenhuma no worker (`backend/api/src/scheduler/finance-jobs.ts`) |
| Trilha de auditoria | "NÃO há expurgo automático (nenhum job, política ou gatilho apaga evento)" | `20261201120000_audit_trail.sql:18` |

## 2. Fontes legais citadas (o que cada uma diz, em resumo)

| Fonte | O que importa aqui | Conferência |
|---|---|---|
| CTN (Lei 5.172/1966) art. 173 | Decadência: o Fisco pode lançar o tributo em 5 anos, contados do 1º dia do exercício seguinte àquele em que o lançamento poderia ser feito. Para fato do ano A, o prazo acaba, em regra, em 31/12 de A+5. | Texto conhecido; a validar com contador a aplicação por tributo (lançamento por homologação, CTN art. 150 §4º, conta 5 anos do fato gerador). |
| CTN art. 174 | Prescrição: 5 anos da **constituição definitiva** do crédito. Pode terminar bem depois de A+5 (ex.: crédito constituído em A+4 prescreve em A+9). | idem |
| CTN art. 195, parágrafo único | Livros e comprovantes devem ser conservados **até a prescrição** dos créditos tributários a que se referem. | idem. Consequência: 31/12 de A+5 pode ser **curto** quando há lançamento, parcelamento, fiscalização ou processo. |
| Código Civil art. 1.194 | O empresário conserva escrituração, correspondência e demais papéis "enquanto não ocorrer prescrição ou decadência" dos atos neles consignados. | Texto conhecido; prazo concreto a validar. |
| Código Civil art. 205 e art. 206 §5º, I | Prescrição geral de 10 anos; 5 anos para cobrança de dívidas líquidas constantes de instrumento público ou particular. | Aplicação a títulos e contratos: a validar com jurídico. |
| Código Civil art. 354 | Imputação do pagamento (juros antes do capital) — citado no ADR-0001 L-02, não é guarda. | — |
| Lei 8.218/1991 art. 11 | Quem usa sistema eletrônico para escrituração mantém os arquivos digitais à disposição da Receita pelo prazo decadencial. | A validar (redação vigente). |
| SPED / ECD / EFD | Arquivos e livros digitais guardados pelo prazo decadencial/prescricional. | Prazos e atos (IN RFB vigentes): **a validar com contador**. Não há SPED na F3 (F8). |
| NF-e / NFS-e (Ajuste SINIEF 07/05 e normas municipais) | Emitente e destinatário guardam o XML pelo prazo da legislação tributária. | **A validar** (F4). |
| LGPD (Lei 13.709/2018) art. 15 e 16 | Fim do tratamento → eliminação; a conservação é permitida para cumprimento de obrigação legal ou regulatória (art. 16, I), entre outras hipóteses. | Texto conhecido. |
| LGPD art. 18 e 19 | Direitos do titular; resposta em até 15 dias (o código usa `SUBJECT_REQUEST_DUE_DAYS = 15`, `subject-requests.types.ts:24-25`). | Texto conhecido. |
| LGPD art. 37 | Controlador e operador mantêm registro das operações de tratamento. | Prazo não fixado na lei: a definir. |
| Marco Civil da Internet (Lei 12.965/2014) art. 15 | Provedor de aplicação guarda registros de acesso à aplicação por **6 meses** (mínimo). | Texto conhecido. |
| CDC art. 42 e 43 | Cobrança sem constrangimento (régua); cadastros de consumo. | Não fixa guarda; serve de prova. |
| Open Finance (Resolução Conjunta BCB/CMN nº 1/2020 e regulamentação) | Regras de consentimento e registro. | **A validar** com o parceiro regulado. |
| Regulamento do Pix (Resolução BCB nº 1/2020 e anexos) | Regras de Pix Automático e registros. | **A validar** com o parceiro/PSP. |

## 3. Matriz proposta

"A" = ano do fato de referência indicado na linha. "Guarda estendida" = enquanto houver título em aberto, cobrança,
parcelamento, fiscalização, processo administrativo ou judicial ligado ao registro (trava legal, *legal hold*), o prazo
não corre. Tudo depende de validação.

| # | Classe documental | Tabelas / artefatos | Fato de referência | Base legal / regulatória | Prazo proposto | Depois do prazo |
|---|---|---|---|---|---|---|
| 1 | Título financeiro (a pagar/receber) e parcelas | `fin_documents`, `fin_installments`, `fin_allocations`, `fin_renegotiations*`, anexos do título | última baixa, cancelamento ou renegociação | CTN 173, 174, 195 p.ú.; CC 1.194; CC 206 §5º I | **31/12 de A+5, com guarda estendida** (mínimo); máximo a validar | anonimizar o titular (nome/documento só em `privacy_retention_records`); valores e datas ficam enquanto a classe 2 existir |
| 2 | Baixas, estornos, razão e transferências | `fin_settlements`, `fin_ledger_entries`, `fin_transfers` | data do fato (`paid_on`, `entry_date`) | CC 1.194; CTN 195 p.ú.; Lei 8.218/91 art. 11 (a validar) | **o maior entre** 31/12 de A+5 e o prazo da classe 1 do título ligado; com guarda estendida | não se apaga linha isolada (só-inserção); eliminação por período inteiro e por empresa, depois de exportar o razão (decisão da dona + contador) |
| 3 | Extrato bancário | `fin_bank_transactions`, `fin_statement_imports` (arquivo OFX/CSV e hash) | `posted_on` | CC 1.194; CTN 195 p.ú. (comprovante) | **31/12 de A+5, com guarda estendida** se a linha estiver conciliada com título da classe 1 | contraparte anonimizada; arquivo original eliminado, hash fica |
| 4 | Cobrança emitida e avisos do provedor | `fin_charges`, `fin_charge_payment_rechecks`, `provider_webhook_events`, `fin_unapplied_payments`, `fin_pix_webhook_hooks` | pagamento, cancelamento ou expiração | prova da liquidação (CC 1.194); LGPD 16 I | cobrança: segue a classe 1. **Corpo bruto do aviso** (tem dado pessoal): prazo operacional curto, **a validar** (proposta técnica: 180 dias), depois só o resumo e o hash | pagador vira rótulo anonimizado (já feito na H1); corpo bruto eliminado |
| 5 | Nota fiscal (F4) | XML/PDF da NF-e/NFS-e, eventos | autorização | Ajuste SINIEF 07/05; CTN 173/195 | **a validar com contador** (F4) | — |
| 6 | Contrato (venda recorrente, mandato Pix Automático) | `sales_contracts`, `fin_pix_mandates`, `fin_payment_*` ligados | fim do contrato/mandato | CC 205 / 206 §5º I (a validar); regulamento do Pix (a validar) | fim do contrato + prazo prescricional aplicável: **a validar com jurídico** | anonimizar |
| 7 | Dado cadastral (pessoa, contato) | `parties` e satélites | último vínculo ativo | LGPD 15, 16, 18 | enquanto houver relação ativa ou registro retido das classes 1–6 que precise dele; sem isso, eliminar/anonimizar a pedido. **Prazo de inatividade a definir pela dona** | nome e documento só em `privacy_retention_records` até o fim da guarda mais longa ligada |
| 8 | Trilha de auditoria (negócio) | `audit_trail` | data do evento | LGPD 37; CC 1.194 (prova); Plano §18.16 | **igual ao documento auditado** (o maior prazo entre as classes ligadas) | hoje não há expurgo (`20261201120000_audit_trail.sql:18`); quando houver, por classe e com exportação |
| 9 | Log técnico e de acesso | logs da API, worker, proxy | data do registro | Marco Civil art. 15 (6 meses, mínimo) | **6 meses**; máximo a definir (custo e LGPD) | eliminar |
| 10 | Mensagens da régua | `fin_dunning_messages`, `fin_dunning_dispatches`, recibos de entrega | envio | CDC 42 (prova de cobrança regular); LGPD 7 | **a validar** (proposta técnica: o mesmo da classe 1 do título cobrado). As mensagens não guardam destinatário nem texto (F3-E7) | eliminar |
| 11 | Preferência de não contato (opt-out da régua) | `fin_party_dunning_prefs` | pedido do cliente | LGPD 18 §2º (oposição) | **enquanto o cadastro existir** (prova de que a oposição é respeitada) | eliminar junto com o cadastro; o `down` da régua recusa apagar com preferência a partir da FIX5 (implementada, ainda sem commit) |
| 12 | DDA (boletos contra a empresa) | `fin_dda_boletos` | vencimento ou decisão | lançado como título → classe 1; ignorado → sem obrigação fiscal aparente | lançado: classe 1. **Ignorado: prazo curto a validar** (proposta técnica: 1 ano) | anonimizar beneficiário (já feito na FIX4) |
| 13 | Lote de pagamento e aprovações (alçada) | `fin_payment_batches`, `fin_payment_batch_items`, `fin_payment_approvals`, `fin_approval_policies` | execução do lote | prova da autorização (Plano §18.16); CC 1.194 | **o mesmo da baixa ligada (classe 2)** | — |
| 14 | Conexões e consentimentos de Open Finance | `fin_bank_connections` e eventos | revogação ou expiração do consentimento | regulamentação do Open Finance (**a validar**) | **a validar com o parceiro regulado** | credenciais e tokens eliminados na revogação (não é guarda) |
| 15 | Pedidos do titular (LGPD) | `privacy_subject_requests`, `privacy_retention_records` | conclusão do pedido | LGPD 18, 19, 37 | **a validar** (proposta técnica: 5 anos, prova de atendimento) | — |
| 16 | Importação e migração | planilhas de importação (C7), `legacy_migration_reports` | conclusão da importação | nenhuma obrigação própria | planilha bruta: **proposta técnica 90 dias**; relatório de reconciliação segue a classe 1 | eliminar a planilha |
| 17 | Eventos contábeis (ADR-0003) | `accounting_events` | `occurred_on` | CC 1.194; Lei 8.218/91 art. 11 (a validar) | o mesmo da classe 2 | não se apaga evento isolado |
| 18 | Credenciais e segredos | `integration_connections` (cifrado) | revogação | segurança, LGPD 46 | **não é guarda**: eliminar na revogação | — |

Depois do **cancelamento da assinatura** (Plano §18.15): modo só leitura/arquivo para as classes 1–6, 8, 13 e 17 até o
fim da guarda, com exportação. Regras de acesso, cobrança (se houver) e eliminação ao fim **dependem da dona**
(PEND-08). Não prometer guarda gratuita nem prazo antes do contrato.

## 4. Tarefa F3-GUARDA — ajuste da H1

**DoR:** ID F3-GUARDA · fase F3 · depois da F3-AE (mesma área de migração) e antes do gate da F3 · branch da fase ·
owner: 1 subagente Claude Opus (LGPD + migração) · depende da validação PEND-07 só para os **valores**: o código nasce
com a tabela de políticas e os valores marcados `a_validar = true`.

**O que fazer:**

1. Tabela versionada `public.privacy_retention_policies` (classe, fato de referência, regra de cálculo, anos, guarda
   estendida sim/não, base legal em texto, `validated_by`, `validated_at`, `version`, `a_validar`), semeada com a matriz
   acima; só-inserção por versão (nova versão, nunca edição).
2. Trocar a constante `FISCAL_RETENTION_YEARS` (`subject-requests.types.ts:28-29`) e `fiscalRetentionUntil`
   (`party-anonymizer.ts:96-101`) por `retentionUntil(classe, datas, contexto)` que lê a política da versão vigente e
   aplica a guarda estendida (título aberto, cobrança viva, parcelamento etc.).
3. Trocar o `make_date(ano + 5, 12, 31)` das funções SQL (`20261203001700_f3_lgpd_financeiro.sql:310-313`, `:368`;
   `20261203001750_...:273`, `:289`) por uma função `dz23_private.retention_until(classe, data, ...)` que lê a mesma
   tabela (funções recriadas numa migração nova; as migrações antigas não são alteradas).
4. `privacy_retention_records` ganha `policy_class` e `policy_version`; `legal_basis` passa a vir da política (não do
   texto fixo de `subject-requests.types.ts:31`).
5. `financeFactDate` deixa de usar `now.toISOString().slice(0, 10)` (dia UTC) e passa a `businessToday()`
   (`party-anonymizer.ts:144-147`; ADR-0002 §5).
6. **Não** criar expurgo automático nesta tarefa: a eliminação ao fim da guarda (rotina que anonimiza/elimina o que
   venceu, com relatório e exportação antes) vira a tarefa **F3-EXPURGO** depois da validação jurídica, porque é
   irreversível e precisa de aprovação da dona.
7. Testes: unidade por classe (datas de borda: 31/12 × 01/01, guarda estendida com título aberto); integração no
   Postgres (anonimização grava `policy_class`/`policy_version`; mesma data e política dão o mesmo `retention_until` no TS
   e no SQL); estático da migração; testes antigos da F2/F3 que fixam "31/12 do 5º ano" são atualizados com motivo
   registrado (Plano §18.8).

**Migração:** próximo número livre depois da 001770 da F3-AE (proposta `20261203001780_f3_guarda_por_classe.sql` +
`down/`), antes da `001800` reservada à C5.

**Aceite:** nenhum `retention_until` calculado fora da política; a classe e a versão gravadas em cada registro de guarda;
política com `a_validar = true` aparece como pendência no relatório da fase; testes verdes; auditoria sem CRÍTICO/ALTO.
