# Matriz de guarda por classe documental (Plano Mestre V3.1 §18.15)

- **Situação:** **implementado (prazos técnicos a validar)** — F3-GUARDA + F3-EXPURGO, 09/12/2026, migração
  `20261203001800_f3_guarda_por_classe.sql`. Proposta técnica da F3-PRE (09/12/2026). **Não é parecer jurídico nem
  contábil.** Todo prazo marcado "a validar" depende de contador e advogado (pendência PEND-07, mantida no estado do projeto fora do repositório); enquanto isso o
  código usa o **mínimo legal citado** na própria matriz e marca a origem do valor. Nenhum número foi inventado.
- **Base de código:** HEAD `36c57bf5` + F3-GUARDA (sem commit; o coordenador faz). Evidências: `evidencias/F03/GUARDA/`.
- **Por que existe:** o Plano §18.15 proíbe "um prazo genérico de 5 ou 10 anos a todos os dados". Até a F3-GUARDA a LGPD
  do titular (F2-H3 e F3-H1) aplicava **31/12 do 5º ano depois do fato** a tudo e nada era eliminado ao fim da guarda.

## 1. Como está agora (implementado)

| Onde | O que faz | Arquivo |
|---|---|---|
| Catálogo no TypeScript (único lugar) | as 9 classes da §3 (1–9), a 19 (ordem de serviço: v1 `20261213000360`, v2 vigente `20261222000600`) e a 20 (exportação de relatório, `20261222000600`), com todas as versões, regra, prazo, guarda estendida, base legal, "depois do prazo", origem do valor e `aValidar` | `backend/api/src/privacy/retention/retention-policy.ts` |
| Espelho no banco | `public.privacy_retention_policies` (global, versionada, só-inserção: nova versão = linha nova) semeada com os mesmos valores; `dz23_private.privacy_retention_until(classe, fato, ligados[], trava)` faz a mesma conta | `20261203001800_f3_guarda_por_classe.sql` |
| Prova de igualdade | a semente = o catálogo (texto) e a tabela + a função = o catálogo + `retentionUntil` (grade de datas × todas as classes, com ligados e trava, no Postgres) | `backend/tests/f3-guarda-migration.test.ts`, `backend/tests/f3-guarda.integration.test.ts` |
| Anonimização do titular | cada registro de guarda leva **classe, versão e a base legal da classe** (`privacy_retention_records.policy_class`, `policy_version`, `legal_basis`); venda/pedido, título e DDA → classe 1; contrato com cobrança e Pix Automático → classe 6; linha de extrato → classe 3, e **conciliada segue o título**; sem data → dia de negócio de São Paulo (`businessToday`) | `party-anonymizer.ts`, `subject-requests.repository.ts`, funções `f3_anonymize_party_finance` / `f3_anonymize_party_dda` recriadas na 001800 |
| Banco recusa prazo fora da política | gatilho BEFORE INSERT em `privacy_retention_records`: sem classe → `PRIVACY_RETENTION_POLICY_REQUIRED`; classe que não é a da fonte → `PRIVACY_RETENTION_POLICY_CLASS_MISMATCH`; base legal diferente da classe → `PRIVACY_RETENTION_LEGAL_BASIS_MISMATCH` | 001800 |
| Fato do título | competência, vencimentos, baixas, **cancelamento e renegociação** (o mais recente), num lugar só | `dz23_private.privacy_document_fact_date` |
| Guarda estendida (*legal hold*) | o prazo não corre com título em aberto, cobrança viva, parcelamento em aberto, pagamento sem título pendente, contrato/mandato vivo ou **processo** registrado em `public.privacy_legal_holds` (judicial, administrativo, fiscalização, parcelamento fiscal; encerrar é final, nunca se apaga) | `privacy_document_holds`, `privacy_retention_record_holds` |
| Fim da guarda (F3-EXPURGO) | rotina `lgpd-expurgo-guarda` do worker (1×/dia por empresa, lotes de 100, até 20 lotes) chama `dz23_private.privacy_purge_expired` (SECURITY DEFINER, só a empresa da transação). **Modo simular por padrão** (decisão D1 abaixo) | `backend/api/src/privacy/retention/retention-purge.job.ts`, `backend/api/src/scheduler/privacy-jobs.ts` |
| Trilha da eliminação | `privacy_purge_runs` (cada rodada, simulada ou real, só contagens) e `privacy_purge_events` (cada eliminação: classe, fonte, id, prazo — nunca o dado eliminado), ambas só-inserção; um evento `privacy.retention.purge` na `audit_trail` por lote que eliminou | 001800 + rotina |
| Nunca apagado | razão (classe 2, só-inserção) e `audit_trail` (classe 8): o expurgo só **conta** o razão vencido (`ledgerPendingDecision`) | 001800 |
| Classe ordem_servico (F5-E1, junção da onda 1) | anexos da OS com `retention_class = 'ordem_servico'` (CHECK), linha nunca apagada (gatilho), remoção de foto só fora da guarda (OS em edição e sem aceite); a classe **19** está no catálogo e na tabela com a v1 `indeterminado` (histórico) e a v2 vigente de 60 meses para fotos e traço (`20261222000600`); a OS, o aceite e a linha do tempo não expiram; a LGPD do titular anonimiza o aceite da OS no MESMO COMMIT do pedido (nome → rótulo, documento → nulo; o SHA-256 do conteúdo fica) | `20261213000350_f5_ordens_de_servico.sql`, `20261213000360_f5_guarda_ordem_servico.sql`, `service-orders/acceptance/party-anonymizer-link.ts` |

### 1.1 O que o expurgo faz por classe ("Depois do prazo")

| Classe | O que existe no banco | O que o expurgo faz (modo real) |
|---|---|---|
| 1 título (e venda/pedido, DDA) | registro de guarda com nome e documento | apaga o **registro de guarda** vencido e sem trava; o título continua (já mascarado na anonimização) |
| 2 razão | lançamentos só-inserção | **nada**; conta como pendente de decisão (eliminação por período inteiro e por empresa, depois de exportar: dona + contador) |
| 3 extrato | linhas mascaradas na anonimização; do arquivo OFX/CSV o DZ23 **nunca guardou o conteúdo**, só o nome e o SHA-256 | apaga o registro de guarda da linha; o **nome do arquivo** vira `arquivo original eliminado ao fim da guarda (LGPD)` e o **hash fica** |
| 4 aviso do provedor | o **corpo bruto nunca é gravado** (`provider_webhook_events` só tem `payload_sha256`; não há coluna de corpo) | nada a eliminar; conta os avisos que passaram dos 180 dias |
| 5 nota fiscal | — (F4). F4-E5: `fiscal_documents.provider_request` (corpo da 1ª transmissão ao emissor, com CPF e endereço) fica **cifrado** (AES-256-GCM, como as credenciais) e **só enquanto a nota pode precisar do reenvio com a mesma referência** (pendente, ou não enviada que o emissor disse não ter); o serviço apaga na saída da incerteza e o CHECK `fiscal_documents_provider_request_retention_check` recusa o corpo em qualquer outro estado. Nunca sai em rota, log, trilha ou evento | nada a eliminar do corpo do envio (já apagado quando a nota fica final); o resto da classe 5 segue a F4 |
| 6 contrato / Pix Automático | registro de guarda | apaga o registro de guarda vencido (trava: contrato ativo/suspenso, mandato vivo) |
| 7 cadastro | o cadastro já anonimizado (rótulo) | nada a mais (o nome só existia nos registros de guarda) |
| 8 auditoria | `audit_trail` | **nada** (não é lida nem mexida) |
| 9 log técnico | fora do banco (log da API/worker/proxy) | fora do expurgo: rotação de log da infraestrutura (a definir no deploy) |

### 1.2 Decisões tomadas em autonomia (aguardam ratificação)

- **F3-GUARDA-D1 — expurgo em modo SIMULAR por padrão.** A rotina só conta o que eliminaria (fica em `privacy_purge_runs`)
  até a dona ratificar a matriz (PEND-07). O modo real só liga com `PRIVACY_PURGE_MODE=real` no ambiente do worker, e só
  depois que a variável entrar no esquema de configuração (junção 4 em `evidencias/F03/GUARDA/juncoes.md`); sem ela, é
  sempre simular. Motivo: eliminar é irreversível e os prazos não foram validados.
- **F3-GUARDA-D2 — "a validar" = mínimo legal citado.** Classes 1, 2, 3, 5 e 6: 31/12 do 5º ano depois do fato (CTN 173 /
  CC 206 §5º I); classe 9: 6 meses (Marco Civil art. 15). Classe 4: 180 dias (proposta técnica da matriz). Classes 7 e 8:
  o maior prazo ligado. Todas com `a_validar = true`; a origem está em `value_origin`.
- **F3-GUARDA-D3 — DDA e venda/pedido na classe 1.** A matriz põe o DDA ignorado na classe 12 ("prazo curto a validar",
  proposta 1 ano), fora das classes 1–9 desta tarefa: o DDA fica na classe 1 (guarda a mais é o lado seguro). Venda e pedido
  (não listados na matriz) também ficam na classe 1 (comprovam a obrigação do título).
- **F3-GUARDA-D4 — prazo gravado sem a trava.** O `retention_until` gravado é a data pela regra da classe; a guarda estendida
  é conferida no dia em que o prazo vence (o expurgo recalcula travas e o fato do título). Assim um título reaberto por
  estorno depois da anonimização segura a guarda sem reescrever o registro.

### 1.3 O que ainda falta (fora desta tarefa)

- Validação dos prazos por contador e advogado (PEND-07) e ratificação da decisão D1 pela dona.
- Tela/rota para registrar e encerrar a trava de processo (`privacy_legal_holds`): hoje só pelo banco (app com INSERT e
  UPDATE só do encerramento). Proposta: onda de telas da LGPD.
- Classes 10–18 da matriz (régua, opt-out, DDA ignorado, lotes, Open Finance, pedidos LGPD, importação, eventos contábeis,
  credenciais): continuam sem expurgo próprio.
- Eliminação do razão por período (classe 2): decisão da dona + contador; o expurgo só conta.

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
| 19 | Ordem de serviço (fotos, traço e aceite do cliente) | `service_order_attachments` (objetos em `service-orders/<inquilino>/<empresa>/<OS>/…`), `service_order_acceptances`, `service_orders`, `service_order_events` | conclusão, faturamento ou cancelamento da OS | LGPD 16 I; CDC 26 e 27 (vício e fato do serviço; a validar); CC 206 §5º I (cobrança; a validar) | **v2 (decisão da dona delegada ao coordenador, 22/12/2026, PEND-85/PEND-88; FIX-PEND-88):** fotos e traço guardados **5 anos depois do fechamento da OS** (última passagem para concluída, faturada ou cancelada), contados na data de negócio no fuso da empresa (vence no próprio dia; 29/02 → 28/02), mesmo depois de anonimizados; processo aberto em `privacy_legal_holds` para o cliente da OS segura o prazo; OS sem passagem registrada não vence (falha fechada). A regra vive em `dz23_private.f6_service_order_media_candidates` (migração `20261222000200_f6_expurgo_midia_os.sql`) e roda na rotina `expurgo-midia-os` do worker de operações. O prazo é a v2 (`meses`, 60) do catálogo `retention-policy.ts` e da tabela `privacy_retention_policies` (`20261222000600_f6_guarda_classes_19_20.sql`), lida pela própria função; a v1 `indeterminado` fica como histórico. A OS, o aceite e os eventos não expiram | anonimizar nome e documento do aceite (LGPD do titular, F5-E1, ligado ao pedido do titular na junção da onda 1) mantendo a OS, os valores e o SHA-256 do conteúdo; fotos e traço: no fim do prazo o objeto é apagado do armazenamento e a referência (`object_key`) zerada; a linha do anexo fica (id, tipo, tamanho, SHA-256, `purged_at`) e o aceite continua apontando para ela |
| 20 | Exportação de relatório (arquivo transitório, `exportacao_relatorio`) | objetos em `tenants/<inquilino>/companies/<empresa>/reports/exports/<id>.<ext>` (CSV/XLSX/PDF), linha em `report_exports` | geração do arquivo (`finished_at`) | LGPD 6 III (necessidade) e 16; sem obrigação própria de guarda | **proposta técnica 7 dias (PEND-94)**: `expires_at = finished_at + 7 dias` (v1 no catálogo e na tabela, `20261222000600`); vencido, o download responde 410 | a rotina `limpeza-exportacoes` (worker:relatorios, uma vez por dia de negócio a partir das 03:30 no fuso da empresa) apaga o objeto e marca `expirado`; a linha fica (quem pediu, relatório, filtros normalizados, SHA-256, linhas, bytes) com a trilha `reports.export.*` (classe 8) — nunca o conteúdo |
| 21 | Atendimento: conversa, contato e vínculo com o negócio (F7) | `inbox_conversations`, `inbox_messages`, `inbox_contacts`, `inbox_contact_identities`, `inbox_conversation_links`, `inbox_audit_events` | última mensagem da conversa; o vínculo segue o registro ligado (venda, cobrança, nota) | LGPD 15 e 16; CDC 42 (prova de cobrança); PEND-113 | **a validar** (advogado, PEND-113). Nada é apagado por prazo até lá | hoje nada: o conteúdo da conversa ainda não entra na exportação nem na anonimização do titular (tarefa própria da F7). A cobrança enviada é prova: guardar ao menos o prazo da classe 1 |
| 22 | Autorização e saída de mensagens (F7) | `messaging_consents`, `messaging_consent_events` (só inserção), `messaging_dunning_consent`; `messaging_templates` e `inbox_channel_throttles` não têm dado pessoal | revogação da autorização, ou última mensagem enviada com base nela | LGPD 8º §2º (o ônus da prova do consentimento é do controlador), 15 e 16; política do WhatsApp | **a validar**: enquanto valer e, depois, o prazo da prova (proposta: o da classe 1) | nunca apagar o pedido de "não receber" enquanto o contato existir; no fim, manter a prova sem o nome |
| 23 | Aplicativos autorizados (OAuth, F7) | `oauth_codes`, `oauth_tokens`, `oauth_grants`, `oauth_clients`, `oauth_audit_events` | vencimento do código; vencimento ou revogação do token | segurança (LGPD 46); sem obrigação própria de guarda | código **1 dia** depois de vencer; token **90 dias** depois de vencer ou ser revogado (R-F7-24, a validar) | a rotina `limpeza-oauth` (worker de operações, uma vez por dia) apaga; os prazos ficam no banco (`20270101000450`). Autorização, aplicativo e trilha ficam. Só há resumo SHA-256 de código, token e segredo |
| 24 | Pedido de loja (marketplace, F7) | `marketplace_stores`, `marketplace_item_mappings`, `marketplace_orders`, `marketplace_order_events` (só inserção), `marketplace_sync_cursors` | o da venda que o pedido gerou; sem venda, a última mudança do pedido | a da venda (classe 1); LGPD 6 III | **segue a classe 1** quando virou venda; sem venda, a validar | nada a anonimizar na linha: ela não guarda nome, documento nem endereço, só o código do comprador na loja; o cadastro do cliente segue a classe 7 |
| 25 | Avisos enviados a sistemas externos (webhooks de saída, F7) | `webhook_outbound_events`, `webhook_deliveries`, `webhook_endpoints`, `webhook_capture_state` | criação do evento ou da entrega | sem obrigação própria; prova técnica de entrega | **30 dias** (`WEBHOOK_RETENTION_DAYS`, de 7 a 365; proposta técnica, a validar) | a rotina `limpeza-webhooks` (worker de integrações) apaga evento e entrega por função do banco; destino e janela ficam. O corpo leva só tipo, id do registro, empresa e horário |
| 26 | Conta da empresa no emissor de notas (F7) | `fiscal_issuer_accounts` (chave e segredo cifrados) | encerramento da empresa | segue a guarda das notas que ela alcança (classe das notas fiscais) | **não apagar enquanto houver nota em guarda**: sem a chave a empresa não alcança as próprias notas no emissor | nada de pessoa física na linha: só ids, situação e envelopes cifrados. Empresa suspensa sai da rotina; nada é apagado |

Depois do **cancelamento da assinatura** (Plano §18.15): modo só leitura/arquivo para as classes 1–6, 8, 13 e 17 até o
fim da guarda, com exportação. Regras de acesso, cobrança (se houver) e eliminação ao fim **dependem da dona**
(PEND-08). Não prometer guarda gratuita nem prazo antes do contrato.

## 4. Tarefa F3-GUARDA — ajuste da H1 (feita)

A especificação original desta seção (tabela versionada, `retentionUntil` único, função SQL igual, classe e versão no
registro de guarda, `businessToday`, testes) foi implementada na F3-GUARDA (§1). Diferenças em relação ao texto original:

- **Migração:** `20261203001800_f3_guarda_por_classe.sql` (o número 001780 proposto aqui foi pedido como 001800 pelo
  coordenador).
- **Item 6 (expurgo):** a F3-EXPURGO entrou junto, mas em **modo simular por padrão** (decisão D1): nada é eliminado até a
  dona ratificar a matriz e ligar o modo real.
- **Aceite:** nenhum `retention_until` novo é gravado fora da política (o banco recusa registro sem classe); classe e versão
  em cada registro novo; toda política nasce `a_validar = true` (pendência PEND-07 no relatório da fase); testes verdes
  (`evidencias/F03/GUARDA/README.md`). Falta a auditoria tripla do lote.
