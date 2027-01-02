import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { businessTypeIds } from '../api/src/operational-onboarding/index.js';

/*
 * F0-C2: a cadeia antiga de migrações virou uma linha de base única, gerada do
 * pg_dump de um banco novo com a cadeia aplicada. Os testes antigos conferiam o
 * texto de cada migração; aqui as mesmas propriedades de segurança são
 * conferidas no esquema final, objeto por objeto.
 *
 * F0-C4: uma migração para a frente fecha as lacunas herdadas (RLS, append-only,
 * search_path). As propriedades de RLS e de privilégio são conferidas no efeito
 * somado da linha de base com ela; o banco real é conferido em
 * rls-coverage.integration.test.ts.
 */

const migrationDir = new URL('../api/src/database/migration/', import.meta.url);
const scriptsDir = new URL('scripts/', migrationDir);
const baselineName = '20261128100000_baseline_dz23_v1.sql';
const c4Name = '20261128110000_rls_e_auditoria_completos.sql';
const sql = readFileSync(new URL(baselineName, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
const c4 = readFileSync(new URL(c4Name, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');

const runtimeRoles = ['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier'] as const;
// Migrações para a frente posteriores à C4 (cada uma conferida no próprio teste).
const FORWARD_MIGRATIONS = [
  '20261128130000_omnichannel_worker_role.sql', // F0-D8: omnichannel-worker-role-migration.test.ts
  '20261128140000_omnichannel_outbound_dispatch.sql', // F0-D8b: omnichannel-outbound-dispatch-migration.test.ts
  '20261128160000_omnichannel_dispatch_at_most_once.sql', // F0-D8c: omnichannel-dispatch-at-most-once-migration.test.ts
  '20261128170000_storage_quota_reservations.sql', // F0-D6c: storage-quota-reservations-migration.test.ts
  '20261128180000_billing_subscription_event_order.sql', // F0-D6d: billing-subscription-event-order-migration.test.ts
  '20261128190000_inbox_message_resend_link.sql', // F0-D8d: inbox-message-resend-link-migration.test.ts
  '20261128200000_billing_snapshot_failure_reconciliation.sql', // F0-D6e: billing-snapshot-failure-reconciliation-migration.test.ts
  '20261128210000_omnichannel_lease_exhausted_sent.sql', // F0-D8e: omnichannel-lease-exhausted-sent.test.ts
  '20261128220000_billing_webhook_claim_subscription_tombstone.sql', // F0-D6f: billing-webhook-claim-tombstone-migration.test.ts
  '20261128230000_omnichannel_settle_exhausted_while_paused.sql', // F0-D8f: omnichannel-d8f-pause-settle.test.ts
  '20261128240000_billing_webhook_claim_token_restrictive_marker.sql', // F0-D6g: billing-claim-token-marker-migration.test.ts
  '20261128250000_c4b_reforcos_rls.sql', // F0-C4b: c4b-rls-reinforcements-migration.test.ts
  '20261128270000_b7_limpeza_final.sql', // F0-B7: b7-cleanup-migration.test.ts
  '20261128280000_e1_remove_tabelas_app_celular.sql', // F0-E1: e1-mobile-tables-migration.test.ts
  '20261128290000_f0g_plataforma_e_catalogo.sql', // F0-G (B1/B3): f0g-plataforma-catalogo-migration.test.ts
  '20261128300000_f0g2_catalogo_somente_leitura.sql', // F0-G2: f0g2-catalogo-privilegios-migration.test.ts
  '20261128310000_f0g3_catalogo_privilegio_coluna.sql', // F0-G3: f0g3-catalogo-colunas-migration.test.ts
  '20261201100000_company_branch.sql', // F1-A4: company-branch.test.ts
  '20261201110000_access_profiles.sql', // F1-C1: access-profiles-migration.test.ts
  '20261201120000_audit_trail.sql', // F1-D1: audit-trail-migration.test.ts
  '20261201130000_user_totp.sql', // F1-E3: user-totp-migration.test.ts
  '20261201140000_workspace_search.sql', // F1-G1: search.test.ts
  '20261201150000_f1fix1_guardas.sql', // F1-FIX1: f1fix1-guardas-migration.test.ts
  '20261201160000_f1_provisionamento_presets.sql', // F1-C3: f1-provisionamento-presets-migration.test.ts
  '20261202000100_f2_recursos_de_acesso.sql', // F2-A2: f2-recursos-de-acesso-migration.test.ts
  '20261202000200_f2_sequencias_documentos.sql', // F2-A3: f2-sequencias-documentos-migration.test.ts
  '20261202000300_f2_tabelas_fiscais_referencia.sql', // F2-A5: f2-tabelas-fiscais-migration.test.ts
  '20261202000400_f2_pessoas.sql', // F2-B1: f2-pessoas-migration.test.ts
  '20261202000500_f2_catalogo.sql', // F2-B2: f2-catalogo-migration.test.ts
  '20261202000600_f2_precos_vendedores_regras.sql', // F2-C1: f2-precos-vendedores-regras-migration.test.ts
  '20261202000700_f2_documentos_de_venda.sql', // F2-C2: f2-documentos-de-venda-migration.test.ts
  '20261202000800_f2_contratos_recorrentes.sql', // F2-D1: f2-contratos-recorrentes-migration.test.ts
  '20261202000900_f2_indices_de_reajuste.sql', // F2-D2: f2-indices-de-reajuste-migration.test.ts
  '20261202000950_f2_referencias_precos_catalogo.sql', // F2-C3: f2-referencias-precos-catalogo-migration.test.ts
  '20261202001000_f2_consultas_de_credito.sql', // F2-B5: f2-consultas-de-credito-migration.test.ts
  '20261202001100_f2_vinculos_venda_receber.sql', // F2-C5: f2-vinculos-venda-receber-migration.test.ts
  '20261202001200_f2_comissoes.sql', // F2-C6: f2-comissoes-migration.test.ts
  '20261202001300_f2_funil.sql', // F2-C7: f2-funil-migration.test.ts
  '20261202001400_f2_importacoes.sql', // F2-E1: f2-importacoes-migration.test.ts
  '20261202001450_f2_contratos_guarda_de_estado.sql', // F2-D3: f2-contratos-guarda-de-estado-migration.test.ts
  '20261202001500_f2_gerador_de_cobrancas.sql', // F2-D4: f2-gerador-de-cobrancas-migration.test.ts
  '20261202001700_f2_lgpd_titular.sql', // F2-H3: f2-lgpd-titular-migration.test.ts
  '20261202001800_f2_migra_registros_legados.sql', // F2-E3: f2-migra-registros-legados-migration.test.ts
  '20261202001900_f2_link_de_orcamento.sql', // F2-C9: f2-link-de-orcamento-migration.test.ts
  '20261202002600_f2_corte_recursos_legados.sql', // F2-I3: f2-corte-recursos-legados-migration.test.ts
  '20261202002700_f2_lgpd_registros_legados.sql', // F2-FIX10: f2-fix10-privacy-legacy-migration.test.ts
  '20261202002800_f2_lgpd_contratos_guarda.sql', // F2-FIX11: f2-fix11-privacy-contracts-migration.test.ts
  '20261202002900_f2_lgpd_historico_etapas.sql', // F2-FIX12: f2-fix12-privacy-stage-history-migration.test.ts
  '20261202003000_f2_fix13_lgpd_pdv_legado.sql', // F2-FIX13: f2-fix13-migration.test.ts
  '20261202003100_f2_fix15_cadastros_integridade.sql', // F2-FIX15: f2-fix15-migration.test.ts
  '20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql', // F2-FIX16: f2-fix16-migration.test.ts
  '20261202003300_f2_fix17_pdv_pendencia_pessoa_titulo.sql', // F2-FIX17: f2-fix17-migration.test.ts
  '20261202003400_f2_fix18_vendedor_credito_guardas.sql', // F2-FIX18: f2-fix18-migration.test.ts
  '20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql', // F2-FIX19: f2-fix19-migration.test.ts
  '20261203000100_f3_recursos_de_acesso.sql', // F3-A1: f3-recursos-de-acesso-migration.test.ts
  '20261203000150_f3_precos_autoria.sql', // F3-H3: f3-precos-autoria-migration.test.ts
  '20261203000200_f3_cadastros_financeiros.sql', // F3-B1: f3-cadastros-financeiros-migration.test.ts
  '20261203000300_f3_titulos_e_razao.sql', // F3-B2: f3-titulos-e-razao-migration.test.ts
  '20261203000400_f3_extratos.sql', // F3-D1: f3-extratos-migration.test.ts
  '20261203000450_f3_saude_integracoes.sql', // F3-F1: f3-saude-integracoes-migration.test.ts
  '20261203000500_f3_conexoes_e_webhooks.sql', // F3-D3: f3-conexoes-e-webhooks-migration.test.ts
  '20261203000600_f3_cobrancas.sql', // F3-E1: f3-cobrancas-migration.test.ts
  '20261203000650_f3_fix2_cobrancas_concorrencia.sql', // F3-FIX2: f3-fix2-cobrancas-concorrencia-migration.test.ts
  '20261203000700_f3_dre_gerencial.sql', // F3-B7: f3-dre-gerencial-migration.test.ts
  '20261203000800_f3_vinculo_venda_parcela.sql', // F3-C1: f3-vinculo-venda-parcela-migration.test.ts
  '20261203000900_f3_comissao_pdv_razao.sql', // F3-C2: f3-comissao-pdv-razao-migration.test.ts
  '20261203001000_f3_migra_financeiro_legado.sql', // F3-C3: f3-migra-financeiro-legado-migration.test.ts
  '20261203001050_f3_recorrencias.sql', // F3-B8: f3-recorrencias-migration.test.ts
  '20261203001060_f3_importacao_financeira.sql', // F3-C7: f3-importacao-financeira-migration.test.ts
  '20261203001100_f3_conciliacao.sql', // F3-D4: f3-conciliacao-migration.test.ts
  '20261203001200_f3_pagamentos_sem_titulo.sql', // F3-E5: f3-pagamentos-sem-titulo-migration.test.ts
  '20261203001300_f3_pix_automatico.sql', // F3-E6: f3-pix-automatico-migration.test.ts
  '20261203001400_f3_lotes_e_alcadas.sql', // F3-E8: f3-lotes-e-alcadas-migration.test.ts
  '20261203001480_f3_pessoa_em_uso_razao.sql', // F3-C4: f3-pessoa-em-uso-razao-migration.test.ts
  '20261203001500_f3_dda.sql', // F3-D6: f3-dda-migration.test.ts
  '20261203001600_f3_regua.sql', // F3-E7: f3-regua-migration.test.ts
  '20261203001700_f3_lgpd_financeiro.sql', // F3-H1: f3-lgpd-financeiro-migration.test.ts
  '20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql', // F3-FIX4: f3-fix4-migration.test.ts
  '20261203001770_f3_eventos_contabeis.sql', // F3-AE: f3-accounting-events-migration.test.ts
  '20261203001795_f3_fix7a_lgpd_guarda_ausente.sql', // F3-FIX7a: f3-fix7a-privacy-migration.test.ts
  '20261203001797_f3_fix8_evento_contabil_e_guarda.sql', // F3-FIX8: f3-fix8-migration.test.ts
  '20261203001798_f3_arred_baixa_de_encargos.sql', // F3-ARRED: f3-arred.integration.test.ts
  '20261203001799_f3_fuso_empresa.sql', // F3-FUSO: f3-fuso-migration.test.ts
  '20261203001800_f3_guarda_por_classe.sql', // F3-GUARDA: f3-guarda-migration.test.ts
  '20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql', // F3-FIX9: f3-fix9.integration.test.ts
  '20261203001802_f3_tarifa_do_provedor.sql', // F3-TARIFA: f3-tarifa-migration.test.ts
  '20261203001803_f3_pdf_extratos_conferencia.sql', // F3-PDF: f3-pdf-migration.test.ts, f3-pdf.integration.test.ts
  '20261203001804_f3_fix10_import_unico_e_menu_fixado.sql', // F3-FIX10: f3-fix10-migration.test.ts, f3-fix10-downs.integration.test.ts, f3-fix10-menu.integration.test.ts
  '20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql', // F3-FIX11: f3-fix11-migration.test.ts, f3-fix10-downs.integration.test.ts, f3-tarifa.integration.test.ts
  '20261203001900_f3_corte_financeiro_legado.sql', // F3-C5: f3-corte-financeiro-legado-migration.test.ts, f3-corte-financeiro-legado.integration.test.ts
  '20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql', // F3-FIX14: f3-fix14-migration.test.ts, f3-fix14.integration.test.ts
  '20261203001902_f3_fix16_pagamento_agendado.sql', // F3-FIX16: f3-fix16.integration.test.ts
  '20261210000100_f4_recursos_de_acesso.sql', // F4-A1: f4-recursos-de-acesso-migration.test.ts, f4-recursos-de-acesso.integration.test.ts
  '20261210000200_f4_estabelecimentos.sql', // F4-A3: f4-estabelecimentos-migration.test.ts, f4-estabelecimentos.integration.test.ts
  '20261210000250_f4_tabelas_fiscais_ampliadas.sql', // F4-B1: f4-tabelas-fiscais-ampliadas-migration.test.ts, f4-tabelas-fiscais-ampliadas.integration.test.ts
  '20261210000400_f4_regras_e_calculos.sql', // F4-C1: f4-regras-e-calculos-migration.test.ts, f4-regras-e-calculos.integration.test.ts
  '20261210000500_f4_perfil_fiscal.sql', // F4-C2: f4-perfil-fiscal-migration.test.ts, f4-perfil-fiscal.integration.test.ts
  '20261210000550_f4_documentos_fiscais_v2.sql', // F4-D4: f4-documentos-fiscais-v2-migration.test.ts, f4-documentos-fiscais-v2.integration.test.ts
  '20261210000560_f4_certificados_e_segredos.sql', // F4-D6: f4-certificados-migration.test.ts, f4-certificados.integration.test.ts
  '20261210000600_f4_arquivo_fiscal.sql', // F4-G1: f4-arquivo-fiscal-migration.test.ts, f4-arquivo-fiscal.integration.test.ts
  '20261210000615_f4_subtipos_de_ramo.sql', // F4-M7: f4-subtipos-de-ramo-migration.test.ts, f4-subtipos-de-ramo.integration.test.ts
  '20261210000620_f4_prestacoes_transporte.sql', // F4-M1: f4-prestacoes-transporte-migration.test.ts, f4-prestacoes-transporte.integration.test.ts
  '20261210000625_f4_declaracao_de_conteudo.sql', // F4-M4: f4-declaracao-de-conteudo-migration.test.ts, f4-declaracao-de-conteudo.integration.test.ts
  '20261210000660_f4_carta_de_correcao.sql', // F4-E2: f4-carta-correcao-migration.test.ts, f4-carta-correcao.integration.test.ts
  '20261210000700_f4_inutilizacao.sql', // F4-E3: f4-inutilizacao-migration.test.ts, f4-inutilizacao.integration.test.ts
  '20261210000720_f4_manifestos_frota.sql', // F4-M3: f4-manifestos-frota-migration.test.ts, f4-manifestos-frota.integration.test.ts
  '20261210000730_f4_mdfe_carregamento_posterior.sql', // F4-M3: f4-mdfe-carregamento-posterior-migration.test.ts, f4-manifestos-frota.integration.test.ts
  '20261210000750_f4_documentos_recebidos.sql', // F4-F1: f4-documentos-recebidos-migration.test.ts, f4-documentos-recebidos.integration.test.ts
  '20261210000800_f4_manifestacao.sql', // F4-F2: f4-manifestacao-migration.test.ts, f4-manifestacao.integration.test.ts
  '20261210000850_f4_vinculo_origem_nota.sql', // F4-H1: f4-vinculo-origem-nota-migration.test.ts, f4-vinculo-origem-nota.integration.test.ts
  '20261210001100_f4_envios_fiscais.sql', // F4-G2: f4-envios-fiscais-migration.test.ts, f4-envios-fiscais.integration.test.ts
  '20261210001200_f4_focus_por_modelo.sql', // F4-FOCUS-PONTE: f4-focus-por-modelo-migration.test.ts, f4-focus-ponte.integration.test.ts
  '20261210001210_f4_fix_incerta_nao_localizada.sql', // FIX-DS-A: f4-fix-incerta-nao-localizada-migration.test.ts, f4-fix-incerta-nao-localizada.integration.test.ts
  '20261210001220_f4_fix_inutilizacao_arquivo.sql', // FIX-DS-B: f4-fix-inutilizacao-arquivo-migration.test.ts, f4-inutilizacao.integration.test.ts
  '20261210001221_f4_fix_envio.sql', // FIX-DS-B: f4-envios-fiscais.integration.test.ts
  '20261210001222_f4_fix_recebidas.sql', // FIX-DS-B: f4-documentos-recebidos.integration.test.ts
  '20261210001230_f4_fix_vinculo_origem_nota.sql', // FIX-DS-C: f4-fix-vinculo-origem-nota-migration.test.ts, f4-fix-vinculo-origem-nota.integration.test.ts
  '20261210001240_f4_fix_guardas_banco.sql', // FIX-DS-D: f4-fix-guardas-banco-migration.test.ts, f4-fix-guardas-banco.integration.test.ts
  '20261210001250_f4_servidor_das_telas.sql', // F4-SRV-TELAS: f4-servidor-das-telas.integration.test.ts
  '20261210001300_f4_evento_contabil_fiscal.sql', // F4-H3: f4-evento-contabil-fiscal-migration.test.ts, f4-evento-contabil-fiscal.integration.test.ts
  '20261210001310_f4_devolucao_complementar.sql', // F4-E4: f4-devolucao-complementar-migration.test.ts, f4-devolucao-complementar.integration.test.ts
  '20261210001320_f4_contingencia.sql', // F4-E5: f4-contingencia-migration.test.ts, f4-contingencia.integration.test.ts
  '20261210001330_f4_fix_auditoria_o6.sql', // FIX-CODEX-O6 (C9): f4-fix-auditoria-o6-migration.test.ts, f4-fix-auditoria-o6.integration.test.ts
  '20261210001340_f4_ctribnac.sql', // F4 tradutor (ONB-T10): f4-ctribnac-migration.test.ts, f4-ctribnac.integration.test.ts
  '20261210001345_f4_fix_guarda_eventos.sql', // F4-FIX-O7 (item 1): f4-fix-o7-guarda-eventos-migration.test.ts, f4-fix-o7-guarda-eventos.integration.test.ts
  '20261210001360_f4_emissao_automatica.sql', // F4-H2: f4-emissao-automatica-migration.test.ts, f4-emissao-automatica.integration.test.ts
  '20261210001370_f4_liquidacao_e_retencoes.sql', // F4-H4: f4-liquidacao-e-retencoes-migration.test.ts, f4-liquidacao-e-retencoes.integration.test.ts
  '20261210001371_f4_recebida_a_pagar.sql', // F4-F3: f4-liquidacao-e-retencoes-migration.test.ts, f4-recebida-a-pagar.integration.test.ts
  '20261210001380_f4_trilha_remocao_certificado.sql', // F4-PEND-SRV (item 2): f4-pend-srv-trilha-remocao-migration.test.ts, f4-pend-srv.integration.test.ts
  '20261210001381_f4_busca_nota_v2.sql', // F4-PEND-SRV (item 4): f4-pend-srv-busca-migration.test.ts, f4-pend-srv.integration.test.ts
  '20261210001382_f4_ipi_cenq.sql', // F4-PEND-SRV (item 7): ver evidencias/F04/PEND-SRV/item7, f4-cenq.integration.test.ts
  '20261210001383_f4_destinatario_exterior.sql', // F4-PEND-SRV (item 8): ver evidencias/F04/PEND-SRV/item8, f4-exterior.integration.test.ts
  '20261210001390_f4_lgpd_fiscal.sql', // F4-H5: privacy-fiscal.test.ts, f4-lgpd-fiscal.integration.test.ts
  '20261210001400_f4_nfcom.sql', // F4-M5: f4-nfcom-migration.test.ts, f4-nfcom.integration.test.ts
  '20261210001401_f4_nfgas.sql', // F4-M6: f4-nfgas-migration.test.ts, f4-nfgas.integration.test.ts
  '20261210001410_f4_intencao_remocao_certificado.sql', // FIX-O8 (item 7): f4-intencao-remocao-certificado-migration.test.ts, f4-certificados.integration.test.ts
  '20261210001420_f4_conferencia_privilegios.sql', // FIX-O8 (item 10): f4-conferencia-privilegios-migration.test.ts
  '20261210001430_f4_corte_fiscal_legado.sql', // F4-L1: f4-corte-fiscal-legado.test.ts, f4-corte-fiscal-legado.integration.test.ts
  '20261210001440_f4_rntrc_por_estabelecimento.sql', // FIX-O9 (item 10): f4-transportador-rntrc.test.ts, f4-fix-o9.integration.test.ts
  '20261210001450_f4_conferencia_gatilhos_autoria.sql', // FIX-O9 (item 21): f4-migracao-privilegio-lista.test.ts, f4-fix-o9.integration.test.ts
  '20261210001460_f4_indices_liquidacao_por_venda.sql', // FIX-O13 (item 1): f4-fix-o13-indices-liquidacao-migration.test.ts, f4-fix-o13-liquidacao-indice.integration.test.ts
  '20261213000100_f5_recursos_de_acesso.sql', // F5-A1: f5-recursos-de-acesso-migration.test.ts, f5-recursos-de-acesso.integration.test.ts
  '20261213000200_f5_razao_de_estoque_v2.sql', // F5-B1: f5-razao-de-estoque-v2-migration.test.ts, f5-razao-de-estoque-v2.integration.test.ts
  '20261213000250_f5_compras.sql', // F5-C1: f5-compras-migration.test.ts, f5-compras.integration.test.ts
  '20261213000300_f5_pdv_centavos_terminais.sql', // F5-D1: f5-pdv-centavos-terminais-migration.test.ts, f5-pdv-centavos-terminais.integration.test.ts
  '20261213000350_f5_ordens_de_servico.sql', // F5-E1: f5-ordens-de-servico-migration.test.ts, f5-ordens-de-servico.integration.test.ts
  '20261213000360_f5_guarda_ordem_servico.sql', // Junção F5 onda 1 (E1): f5-guarda-ordem-servico-migration.test.ts, f5-guarda-ordem-servico.integration.test.ts, f3-guarda.integration.test.ts
  '20261213000370_f5_razao_subtransacao.sql', // F5-B2: f5-razao-subtransacao-migration.test.ts, f5-razao-subtransacao.integration.test.ts
  '20261213000380_f5_pdv_evento_estorno.sql', // F5-D2: f5-pdv-evento-estorno-migration.test.ts, f5-pdv-turno-concorrencia.integration.test.ts
  '20261213000400_f5_agenda.sql', // F5-E2: f5-agenda-migration.test.ts, f5-agenda.integration.test.ts
  '20261213000450_f5_transacoes_cartao.sql', // F5-D4: f5-transacoes-cartao-migration.test.ts, f5-transacoes-cartao.integration.test.ts
  '20261213000500_f5_recebimentos.sql', // F5-C2: f5-recebimentos-migration.test.ts, f5-recebimentos.integration.test.ts
  '20261213000520_f5_alertas_validade.sql', // F5-B3: f5-alertas-validade-migration.test.ts, f5-alertas-validade.integration.test.ts
  '20261213000550_f5_transferencias.sql', // F5-B4: f5-transferencias-migration.test.ts, f5-transferencias.integration.test.ts
  '20261213000600_f5_inventario.sql', // F5-B5: f5-inventario-migration.test.ts, f5-inventario.integration.test.ts
  '20261213000650_f5_ficha_tecnica_producao.sql', // F5-B6: f5-ficha-tecnica-producao-migration.test.ts, f5-ficha-tecnica-producao.integration.test.ts
  '20261213000700_f5_entrada_por_xml.sql', // F5-C3: f5-entrada-por-xml-migration.test.ts, f5-entrada-por-xml.integration.test.ts
  '20261213000750_f5_pdv_fingerprint.sql', // F5-D3: f5-pdv-fingerprint-migration.test.ts, f5-pdv-venda.integration.test.ts
  '20261213000800_f5_compra_a_pagar_e_custo.sql', // F5-C4: f5-compra-a-pagar-migration.test.ts, f5-compra-a-pagar.integration.test.ts
  '20261213000850_f5_os_pecas_mao_de_obra.sql', // F5-E3: f5-os-pecas-mao-de-obra-migration.test.ts, f5-os-pecas-mao-de-obra.integration.test.ts
  '20261213000870_f5_conciliacao_cartoes.sql', // F5-D5: f5-conciliacao-cartoes-migration.test.ts, f5-conciliacao-cartoes.integration.test.ts
  '20261213000900_f5_devolucao_compra.sql', // F5-C5: f5-devolucao-compra-migration.test.ts, f5-devolucao-compra.integration.test.ts
  '20261213001000_f5_sincronizacao_offline.sql', // F5-D6: f5-sincronizacao-offline-migration.test.ts, f5-sincronizacao-offline.integration.test.ts
  '20261213001050_f5_venda_origem_os.sql', // F5-E4: f5-venda-origem-os-migration.test.ts, f5-venda-origem-os.integration.test.ts
  '20261213001100_f5_evento_contabil_estoque.sql', // F5-H1: f5-evento-contabil-estoque-migration.test.ts, f5-evento-contabil-estoque.integration.test.ts
  '20261213001200_f5_corte_legado.sql', // F5-L1: f5-corte-legado.test.ts, f5-corte-legado.integration.test.ts
  '20261213001300_f5_catalogo_caixa_tecnico.sql', // F5-J2-FIX: f5-catalogo-caixa-tecnico-migration.test.ts, f5-catalogo-caixa-tecnico.integration.test.ts
  '20261213001400_f5_terminal_deposito_da_unidade.sql', // FIX-O10A (M-01): f5-o10a-terminal-deposito-unidade.test.ts, f5-o10a-terminal-deposito-unidade.integration.test.ts
  '20261213001500_f5_nota_x_recebimento_manual.sql', // FIX-O10B (M-03): f5-nota-x-recebimento-manual-migration.test.ts, f5-nota-x-recebimento-manual.integration.test.ts
  '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', // FIX-O11A (REQ-F5-011): f5-o11a-conta-inversa-migration.test.ts, f5-o11a-conta-inversa.integration.test.ts
  '20261213001800_f5_lgpd_pdv_os.sql', // FIX-O11D (REQ-F5-121): f5-fix-o11d-lgpd-os-pdv.integration.test.ts
  '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', // FIX-O13A (R2-M-01): fix-o13a-migracao.test.ts, fix-o13a-nota-xml-antes-do-recebimento.integration.test.ts
  '20261213002000_f5_lgpd_pdv_cliente_texto.sql', // FIX-O13C (H-01): f5-fix-o13c-lgpd-pdv-cliente.integration.test.ts
  '20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql', // FIX-O15C (R4-B-03): fix-o15c-cliente-offline-recusada.test.ts, fix-o15c-cliente-offline-recusada.integration.test.ts
  '20261221000100_f6_acesso_relatorios.sql', // F6-A1: access-presets-f6.test.ts, f6-acesso-relatorios-migration.test.ts, f6-acesso-relatorios.integration.test.ts
  '20261221000200_f6_relatorios.sql', // F6-B1: f6-relatorios-migration.test.ts, f6-relatorios.integration.test.ts
  '20261222000200_f6_expurgo_midia_os.sql', // FIX-PEND-88: f6-expurgo-midia-os-migration.test.ts, f6-expurgo-midia-os.integration.test.ts
  '20261222000300_fix_pend_89_atendente_agenda_os.sql', // FIX-PEND-89: fix-pend-89-atendente-agenda-os.test.ts, fix-pend-89-atendente-agenda-os-migration.test.ts, fix-pend-89-atendente-agenda-os.integration.test.ts
  '20261222000400_f6_exportacoes_filtros.sql', // F6-D2: f6-exportacoes-migration.test.ts, f6-exportacoes.integration.test.ts
  '20261222000500_f6_reservas_entrega.sql', // F6-E1: f6-envios-migration.test.ts, f6-envios.integration.test.ts
  '20261222000600_f6_guarda_classes_19_20.sql', // FIX-GUARDA-19: f6-guarda-classes-19-20-migration.test.ts, f6-guarda-classes-19-20.integration.test.ts
  '20261222000700_f6_exportacoes_recorte_tentativas.sql', // FIX-F6-W4: f6-exportacao-recorte-migration.test.ts, f6-exportacao-recorte.integration.test.ts
  '20261222000870_f6_custo_compra_2027.sql', // FIX-CUSTO-2027: fix-custo-2027-migration.test.ts, fix-custo-2027.integration.test.ts
  '20261222000897_f6_valor_cobrado_informado.sql', // FIX-F6-RISCO: f6-risco-valor-cobrado-migration.test.ts, f6-risco-recebimento-2027.integration.test.ts
  '20261222000898_f6_dia_da_venda_do_caixa.sql', // FIX-F6-RISCO: f6-risco-dia-da-venda-migration.test.ts, f6-risco-troca-de-fuso.integration.test.ts
  '20261222000899_f6_abertura_da_conta_no_fuso.sql', // F6-FIX-ABERTURA-FUSO: f3-regua-migration.test.ts, f6-risco-troca-de-fuso.integration.test.ts
  '20261228000100_r27_preco_e_tributos.sql', // R27-A3: r27-preco-e-tributos-migration.test.ts, r27-preco-e-tributos.integration.test.ts
  '20261228000200_r27_trava_do_mes.sql', // R27 DIN-1: r27-din1-trava-do-mes-migration.test.ts, r27-din1-trava-do-mes.integration.test.ts
  '20261228000210_r27_devolucao_cancelada.sql', // R27 DIN-1: r27-din1-devolucao-cancelada-migration.test.ts, r27-din1-devolucao-cancelada.integration.test.ts
  '20261228000220_r27_vigencia_do_grupo_do_dre.sql', // R27 DIN-1: r27-din1-vigencia-do-grupo-migration.test.ts, r27-din1-revisao.integration.test.ts
  '20261228000230_r27_vigencia_do_modelo_de_dre.sql', // R27 DIN-1: r27-din1-vigencia-do-modelo-migration.test.ts, r27-din1-fechamento.integration.test.ts
  '20261228000240_r27_fuso_com_mes_fechado.sql', // R27 DIN-1: r27-din1-fuso-migration.test.ts, r27-din1-fuso.integration.test.ts
  '20261228000300_r27_tributos_cobrados.sql', // R27-B6 (P4): r27-tributos-cobrados-migration.test.ts, migration-cycle.integration.test.ts
  '20261228000310_r27_base_da_comissao.sql', // R27-B6 (D3): r27-comissao.test.ts, migration-cycle.integration.test.ts
  '20261228000320_r27_tipo_de_comprador.sql', // R27-B6 (P9): r27-comprador-publico.test.ts, r27-comprador-publico.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000330_r27_ajuste_de_centavo.sql', // R27 (R-R27-B6-04): r27-ajuste-de-centavo-migration.test.ts, r27-ajuste-de-centavo.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000340_r27_venda_sem_nota_aqui.sql', // R27 (PEND-226): r27-venda-sem-nota-aqui.test.ts, r27-aviso-vendas-sem-nota.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000350_loja_credenciadora_do_cartao.sql', // FISCAL-LOJA (F1): fiscal-pagamento-integrado.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000360_r27_composicao_do_kit_na_venda.sql', // R27 (PEND-330): r27-composicao-do-kit-migration.test.ts, f6-vendas-devolucoes.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000370_cobranca_a_mao_do_contrato.sql', // CBS-MARCO: r27-contrato-os.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000380_cbs_ibs_cobrados_desde_marco.sql', // CBS-MARCO: r27-preco-e-tributos.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000390_fiscal_devolucao_guardada.sql', // MOTOR-ADAPTADOR-2: r27-devolucao-guardada.integration.test.ts, migration-cycle.integration.test.ts
  '20261228000400_mes_em_duvida_do_contrato.sql', // CBS-MARCO-5: r27-contrato-os.integration.test.ts, migration-cycle.integration.test.ts
  '20261229000100_seg_email_comprovado_na_credencial.sql', // SEG-13: account-email-status-migration.test.ts, account-access-ownership.integration.test.ts
  '20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql', // SEG-13: account-email-status-migration.test.ts, account-access-ownership.integration.test.ts
  '20261229000200_seg_atividade_de_conversa_apagada.sql',
  '20261229000210_seg_alcada_da_venda_sem_internet.sql', // seg13-alcada-da-venda-sem-internet.integration.test.ts
  '20261229000220_seg_apagamento_por_etapas.sql', // seg13-conversas-do-titular.integration.test.ts
  '20261229000230_seg_conversa_da_equipe_com_a_sofia.sql', // seg13-conversa-da-equipe.integration.test.ts
  '20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql', // seg13-conversas-do-titular.integration.test.ts
  '20261229000250_seg_apagamento_aguarda_processo.sql', // seg13-conversas-do-titular.integration.test.ts
  '20261229000310_billing_movimentos_e_teste_gratis.sql', // billing-movements-trial.integration.test.ts
  '20261229000320_billing_limites_e_pausa_da_geracao.sql', // billing-movements-trial.integration.test.ts
  '20261229000330_billing_avisos_pendentes_na_administracao.sql', // billing-movements-trial.integration.test.ts
  '20261229000340_billing_pagamento_sem_acesso_e_assinatura_dupla.sql', // billing-movements-trial.integration.test.ts
  '20261229000350_billing_desfecho_do_pagamento_e_conferencia.sql', // billing-movements-trial.integration.test.ts
  '20261229000360_billing_intencao_do_plano_e_conferencia.sql', // billing-movements-trial.integration.test.ts
  '20261229000370_billing_tempo_pago_e_conferencia_diaria.sql', // billing-movements-trial.integration.test.ts
  '20261229000380_billing_abertura_da_contestacao.sql', // billing-movements-trial.integration.test.ts
  '20261229000400_f4_numero_da_transacao_no_evento.sql', // cursor-eventos.integration.test.ts
  '20261229000500_chave_de_acesso_e_codigos_da_conta.sql', // CHAVE-1: chave-de-acesso-migration.test.ts, chave-de-acesso.integration.test.ts
  '20261229000510_chave_de_acesso_suspensa_e_aviso.sql', // CHAVE-1: chave-de-acesso-migration.test.ts, chave-de-acesso-recuperacao.integration.test.ts
  '20261229000520_chave_de_acesso_suspensao_no_banco.sql', // CHAVE-1: chave-de-acesso-migration.test.ts, chave-de-acesso-recuperacao.integration.test.ts
  '20261229000600_seg_hora_do_ultimo_codigo.sql', // account-access-ownership.integration.test.ts
  '20261229000610_seg_guarda_registro_excluido.sql', // SEG-13: seg13-migracoes-fecho.test.ts
  '20261229000620_seg_eliminacao_registro_excluido.sql', // SEG-13: seg13-migracoes-fecho.test.ts
  '20261229000630_seg_registro_de_apagamentos.sql', // SEG-13: seg13-migracoes-fecho.test.ts
  '20261229000640_seg_processo_guarda_emails.sql', // SEG-13: seg13-migracoes-fecho.test.ts
  '20261229000650_seg_apagamento_sem_empresa.sql', // SEG-13: seg13-migracoes-fecho.test.ts
  '20261229000660_seg_origem_do_registro.sql', // SEG-13: seg13-voltas-do-fecho.integration.test.ts
  '20261229000670_seg_confirmacao_da_eliminacao.sql', // SEG-13: seg13-voltas-do-fecho.integration.test.ts
  '20261229000680_seg_troca_de_numero_desfeita.sql', // SEG-13: seg13-voltas-do-fecho.integration.test.ts
  '20261229000690_seg_registro_de_apagamentos_sequencia.sql', // SEG-13: seg13-voltas-do-fecho.integration.test.ts
  '20261229000700_seg_midia_da_sofia.sql', // SEG-13: seg13-midia-da-sofia.integration.test.ts
  '20261229000710_seg_estado_da_recuperacao.sql', // SEG-13: seg13-voltas-do-fecho.integration.test.ts
  '20261229000730_plataforma_trabalho_parado.sql', // plataforma-parados.integration.test.ts
  '20261229000760_seg_origem_do_aceite.sql', // seg-origem-do-aceite.integration.test.ts
  '20261229000770_seg_quem_criou_a_etiqueta.sql', // seg-etiqueta-e-resposta-pronta.integration.test.ts
  '20261229000800_seg_hora_do_ultimo_codigo_da_conta.sql', // SEG-13: seg13-voltas-do-fecho.integration.test.ts, juncao-seg-2.integration.test.ts
  '20261229000810_billing_conferencia_parada.sql', // billing-movements-trial.integration.test.ts
  '20261229000820_billing_checkout_publico_unico.sql', // billing-movements-trial.integration.test.ts
  '20261229000830_billing_inicio_da_conferencia.sql', // billing-movements-trial.integration.test.ts
  '20261229000840_segundo_fator_obrigatorio.sql', // segundo-fator-obrigatorio.integration.test.ts
  '20261229000900_seg_eliminacao_texto_da_equipe.sql', // SEG-13: seg13-texto-da-equipe-guarda.integration.test.ts
  '20261229000910_seg_registro_de_acessos.sql', // PEND-345: seg13-senha-e-vinculo-da-copia.integration.test.ts
  '20261229000920_seg_preco_de_origem_do_contrato.sql', // SEG-13: recurring-contracts.integration.test.ts
  '20261229000930_seg_dia_do_aparelho_a_conferir.sql', // SEG-13: seg13-alcada-da-venda-sem-internet.integration.test.ts
  '20261229000940_seg_chave_de_api_espera_o_dono.sql', // SEG-13: account-access-ownership.integration.test.ts
  '20261229000950_f4_valor_da_autoridade.sql', // fiscal-valor-da-autoridade.integration.test.ts
  '20261229000955_f3_estorno_na_fila.sql', // payment-webhooks.integration.test.ts
  '20261229000960_seg_registro_de_papeis.sql', // PEND-345: seg13-senha-e-vinculo-da-copia.integration.test.ts
  '20261229000965_segundo_fator_decisao_e_integracao.sql', // DEC-90: segundo-fator-obrigatorio.integration.test.ts
  '20261229000970_f3_estorno_em_processamento.sql', // payment-webhooks.integration.test.ts
  '20261229000975_motor_valor_da_autoridade_total.sql', // fiscal-valor-da-autoridade.integration.test.ts, migration-cycle.integration.test.ts
  '20261229000980_f3_estorno_conferido.sql', // payment-webhooks.integration.test.ts
  '20270101000050_f5_credito_no_recebimento_manual.sql', // credito-recebimento-manual.integration.test.ts
];

// Esquema efetivo para RLS e políticas: a linha de base, a C4 e (F0-B8) as migrações para a
// frente, na ordem em que o motor as aplica.
const forwardSql = FORWARD_MIGRATIONS.map((file) => readFileSync(new URL(file, scriptsDir), 'utf8').replace(/\r\n/gu, '\n'));
const schema = [sql, c4, ...forwardSql].join('\n');

// F0-C4 zerou as lacunas herdadas da cadeia antiga. Exceção só com justificativa escrita aqui.
const TENANT_TABLES_WITHOUT_RLS_EXCEPTIONS: Record<string, string> = {};

// Auditoria e evidência que a C4 tornou append-only (REVOKE + gatilho reject_audit_mutation).
const C4_APPEND_ONLY_TABLES = [
  'agent_execution_audit', 'agent_tool_audit_events', 'ai_memory_audit_events', 'auth_session_audit_events',
  'developer_api_key_audit_events', 'document_audit_events', 'external_identity_audit_events', 'fiscal_audit_events',
  'fiscal_provider_preference_audit', 'inbox_audit_events', 'integration_connection_audit_events',
  'integration_oauth_audit_events', 'invoice_history', 'observability_audit_events',
  'observability_integration_audit_events', 'privacy_audit_events', 'sofia_forget_audit_events', 'storage_audit_events',
  'subscription_audit', 'tenant_asset_audit_events', 'tenant_branding_audit_events', 'whatsapp_channel_preference_audit',
].map((table) => `public.${table}`).sort();

type Table = { qualified: string; columns: string[] };

const tables: Table[] = [...sql.matchAll(/^CREATE TABLE (\w+\.\w+) \(\n([\s\S]*?)\n\);$/gmu)].map((match) => ({
  qualified: match[1]!,
  columns: match[2]!.split('\n')
    .map((line) => line.trim().match(/^"?([a-z_][a-z0-9_]*)"? /u)?.[1])
    .filter((name): name is string => Boolean(name) && name !== 'CONSTRAINT'),
}));

// REVOKE UPDATE, DELETE, TRUNCATE da C4 sobre os GRANT da linha de base.
const c4Revoked = new Map([...c4.matchAll(/^REVOKE UPDATE, DELETE, TRUNCATE ON TABLE (\w+\.\w+) FROM ([\w, ]+);$/gmu)]
  .map((match) => [match[1]!, match[2]!.split(', ')] as const));
const tableGrants = [...sql.matchAll(/^GRANT (.+?) ON TABLE (\w+\.\w+) TO (\w+);$/gmu)].map((match) => ({
  privileges: c4Revoked.get(match[2]!)?.includes(match[3]!)
    ? match[1]!.split(',').filter((privilege) => !['UPDATE', 'DELETE', 'TRUNCATE'].includes(privilege)).join(',')
    : match[1]!,
  table: match[2]!,
  role: match[3]!,
})).filter((grant) => grant.privileges.length > 0);

type FunctionDef = { qualified: string; body: string };
// `qualified` usa a assinatura com nomes de parâmetro, a mesma dos GRANT/REVOKE do pg_dump.
const functions: FunctionDef[] = [...sql.matchAll(/^-- FUNCTION: [^\n]+\n(CREATE FUNCTION [\s\S]*?)(?=\n-- [A-Z ]+: )/gmu)].map((match) => ({
  qualified: match[1]!.slice('CREATE FUNCTION '.length, match[1]!.indexOf(' RETURNS ')),
  body: match[1]!,
}));

function rls(table: string, mode: 'ENABLE' | 'FORCE'): boolean {
  return new RegExp(`^ALTER TABLE (ONLY )?${table.replace('.', '\\.')} ${mode} ROW LEVEL SECURITY;$`, 'mu').test(schema);
}

const policies = [...schema.matchAll(/^CREATE POLICY (\w+) ON (\w+\.\w+)([ \n][\s\S]*?);$/gmu)].map((match) => ({
  name: match[1]!,
  table: match[2]!,
  text: match[0],
}));

function policiesOn(table: string): string[] {
  return policies.filter((policy) => policy.table === table).map((policy) => policy.text);
}

function functionName(qualified: string): string {
  return qualified.replace(/\(.*$/u, '');
}

describe('linha de base única do banco (F0-C2)', () => {
  it('começa pela linha de base e a C4, e não há rollback de migrações antigas', () => {
    const files = readdirSync(scriptsDir).filter((file) => file.endsWith('.sql')).sort();
    expect(files.slice(0, 2)).toEqual([baselineName, c4Name]);
    // Depois da C4 só migrações para a frente, cada uma com o seu teste estático.
    for (const file of files.slice(2)) expect(FORWARD_MIGRATIONS, file).toContain(file);
    const down = fileURLToPath(new URL('down/', migrationDir));
    expect(existsSync(down) ? readdirSync(down).filter((file) => file.endsWith('.sql')) : []).toEqual([]);
  });

  it('roda dentro da transação do motor sem vazar configuração para a próxima migração', () => {
    expect(sql).not.toMatch(/^\\/mu); // nenhum meta-comando do psql (\restrict etc.)
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\('search_path', '', false\)/u);
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK);/mu);
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;');
    expect(sql).not.toMatch(/CREATE EXTENSION (?!IF NOT EXISTS)/u);
    expect(sql).not.toMatch(/schema_migrations/u);
    // A C4 qualifica todo nome e não mexe em search_path de sessão nem em transação.
    expect(c4).not.toMatch(/^\\/mu);
    expect(c4).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;|^SET (?!LOCAL )/imu);
    expect(c4).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
  });

  it('cria os papéis só se faltarem, sem login, sem senha e sem atalho de RLS', () => {
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE[^\n]*PASSWORD/iu);
    expect(sql).not.toMatch(/ENCRYPTED PASSWORD|PASSWORD '/iu);
    expect(sql).not.toMatch(/CREATE ROLE[^\n]* LOGIN/u);
    expect(sql).toContain("CREATE ROLE %I NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS");
    expect(sql).toContain('IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name)');
    for (const role of ['dz23_migrator', ...runtimeRoles]) expect(sql).toContain(`'${role}'`);
    expect(sql).toContain('DZ23_DATABASE_ROLE_MUST_NOT_BYPASS_RLS');
    expect(sql).toContain('DZ23_DATABASE_ROLE_MUST_BE_NOINHERIT');
    expect(sql).toContain('DZ23_DATABASE_APP_ROLE_MUST_BE_dz23_app');
    expect(sql).not.toMatch(/ALTER ROLE/u);
  });

  it('força RLS com política em toda tabela com tenant_id que um papel de execução alcança', () => {
    const reachable = new Set(tableGrants
      .filter((grant) => grant.role === 'dz23_app' || grant.role === 'dz23_scheduler')
      .map((grant) => grant.table));
    const tenantTables = tables.filter((table) => table.columns.includes('tenant_id'));
    expect(tenantTables.length).toBeGreaterThan(100);

    const unprotected = tenantTables
      .filter((table) => reachable.has(table.qualified))
      .filter((table) => !rls(table.qualified, 'ENABLE') || !rls(table.qualified, 'FORCE') || policiesOn(table.qualified).length === 0)
      .map((table) => table.qualified)
      .sort();
    // A linha de base traz GRANT explícitos de DML ao papel da aplicação (herdados do ALTER
    // DEFAULT PRIVILEGES da cadeia antiga); a C4 forçou RLS com política em todas. Uma tabela nova
    // com tenant_id sem RLS quebra este teste, a não ser que entre nas exceções justificadas.
    expect(unprotected.filter((table) => !TENANT_TABLES_WITHOUT_RLS_EXCEPTIONS[table])).toEqual([]);
    for (const reason of Object.values(TENANT_TABLES_WITHOUT_RLS_EXCEPTIONS)) expect(reason.length).toBeGreaterThan(20);
    // Toda política nova da C4 é só para a aplicação ou para o migrador.
    for (const policy of [...c4.matchAll(/^CREATE POLICY (\w+) ON (\w+\.\w+) .*$/gmu)]) {
      expect(policy[0], policy[1]).toMatch(/ TO (dz23_app|dz23_migrator) /u);
    }

    // Toda tabela de dz23_api com tenant_id tem RLS forçado (hoje ali só há views).
    const apiTenantTables = tenantTables.filter((table) => table.qualified.startsWith('dz23_api.'));
    expect(apiTenantTables.filter((table) => !rls(table.qualified, 'ENABLE') || !rls(table.qualified, 'FORCE'))).toEqual([]);
    // As views de compatibilidade em dz23_api respeitam o RLS da tabela física.
    const apiViews = [...sql.matchAll(/^CREATE VIEW (dz23_api\.\w+)( WITH \([^)]*\))? AS/gmu)];
    expect(apiViews.length).toBeGreaterThan(0);
    for (const view of apiViews) expect(view[2], view[1]).toContain("security_invoker='true'");
  });

  it('não liga RLS sem forçar e só o migrador tem política irrestrita', () => {
    const enabled = [...schema.matchAll(/^ALTER TABLE (?:ONLY )?(\w+\.\w+) ENABLE ROW LEVEL SECURITY;$/gmu)].map((m) => m[1]!);
    expect(enabled.length).toBeGreaterThan(40);
    expect(enabled.filter((table) => !rls(table, 'FORCE'))).toEqual([]);
    for (const table of enabled) expect(policiesOn(table).length, table).toBeGreaterThan(0);

    expect(policies.length).toBeGreaterThan(90);
    const unrestricted = policies.filter((policy) => /(USING|WITH CHECK) \(true\)/u.test(policy.text));
    expect(unrestricted.length).toBeGreaterThan(0);
    // Exceção: o verificador de rotação lê webhook_events, mas só as colunas de metadado que
    // recebeu por GRANT de coluna (conferido no teste de privilégios).
    const verifierRead = 'CREATE POLICY webhook_events_verifier ON public.webhook_events FOR SELECT TO dz23_rotation_verifier USING (true);';
    expect(sql).toContain(verifierRead);
    for (const policy of unrestricted.filter((p) => p.text !== verifierRead)) {
      expect(policy.text, policy.name).toMatch(/ TO dz23_migrator\s+(USING|WITH CHECK)/u);
    }
    // Políticas de inquilino leem o escopo da transação e falham fechado sem ele.
    expect(schema).not.toMatch(/current_setting\('dz23\.[a-z_]+'::text\)/u);
  });

  it('dá aos papéis de execução só o mínimo e mantém auditoria e evidência append-only', () => {
    expect(sql).not.toMatch(/^GRANT [^\n]* TO PUBLIC;$/mu);
    for (const grant of tableGrants.filter((g) => runtimeRoles.includes(g.role as typeof runtimeRoles[number]))) {
      const privileges = grant.privileges.replace(/\([^)]*\)/gu, '').split(',');
      for (const privilege of privileges) {
        expect(['SELECT', 'INSERT', 'UPDATE', 'DELETE'], `${grant.role} ${grant.privileges} ${grant.table}`).toContain(privilege);
      }
    }
    const appendOnly = /(audit|evidence|attestation|verification|_history)/u;
    // Nenhuma tabela de auditoria/evidência aceita UPDATE/DELETE de papel de execução (a C4 revogou
    // o que a cadeia antiga deixou).
    expect(tableGrants
      .filter((grant) => runtimeRoles.includes(grant.role as typeof runtimeRoles[number]) && appendOnly.test(grant.table))
      .filter((grant) => /UPDATE|DELETE|TRUNCATE/u.test(grant.privileges))
      .map((grant) => grant.table)
      .sort()).toEqual([]);
    // E o gatilho da C4 recusa UPDATE, DELETE e TRUNCATE até do dono.
    expect([...c4.matchAll(/^REVOKE UPDATE, DELETE, TRUNCATE ON TABLE (\w+\.\w+) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;$/gmu)]
      .map((match) => match[1]!).sort()).toEqual(C4_APPEND_ONLY_TABLES);
    for (const table of C4_APPEND_ONLY_TABLES) {
      const name = table.slice('public.'.length);
      expect(c4, table).toContain(`CREATE TRIGGER trg_${name}_append_only BEFORE DELETE OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();`);
      expect(c4, table).toContain(`CREATE TRIGGER trg_${name}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();`);
    }
    // As que a cadeia tornou append-only continuam assim.
    for (const table of ['tenant_asset_audit_events', 'tenant_branding_audit_events', 'sofia_forget_audit_events',
      'operational_onboarding_audit_events', 'auth_session_audit_events', 'secret_rotation_attestations', 'provider_webhook_evidence']) {
      expect(tableGrants.filter((grant) => grant.table === `public.${table}` && /UPDATE|DELETE/u.test(grant.privileges)), table).toEqual([]);
    }

    expect(tableGrants.filter((grant) => grant.role === 'dz23_scheduler')
      .map((grant) => `${grant.privileges} ${grant.table}`).sort()).toEqual([
      'SELECT,INSERT,UPDATE public.auth_password_reset_tokens',
      'SELECT,UPDATE dz23_api.auth_password_reset_request_outbox',
    ]);
    const verifier = tableGrants.filter((grant) => grant.role === 'dz23_rotation_verifier');
    expect(verifier.every((grant) => /^SELECT(,INSERT)?$|^SELECT\(\w+\)$/u.test(grant.privileges))).toBe(true);
    // O verificador lê só metadados do webhook, coluna a coluna, nunca o payload.
    expect(verifier.filter((grant) => grant.table === 'public.webhook_events')
      .every((grant) => /^SELECT\((stripe_event_id|event_type|status|payload_hash|processed_at|created_at|deleted_at)\)$/u.test(grant.privileges))).toBe(true);
  });

  it('protege toda função SECURITY DEFINER (search_path fixo, sem PUBLIC)', () => {
    expect(functions.length).toBe(53);
    const definers = functions.filter((fn) => /SECURITY DEFINER/u.test(fn.body));
    expect(definers.length).toBeGreaterThan(15);
    for (const fn of definers) {
      expect(fn.body, fn.qualified).toMatch(/\n {4}SET search_path TO /u);
      if (/RETURNS trigger/u.test(fn.body)) continue; // função de gatilho não é chamável direto
      expect(sql, fn.qualified).toContain(`REVOKE ALL ON FUNCTION ${fn.qualified} FROM PUBLIC;`);
      const grantees = [...sql.matchAll(new RegExp(`^GRANT ALL ON FUNCTION ${fn.qualified.replace(/[.()$*+?[\]^{}|\\]/gu, '\\$&')} TO (\\w+);$`, 'gmu'))]
        .map((match) => match[1]);
      for (const grantee of grantees) expect(['dz23_app', 'dz23_scheduler'], fn.qualified).toContain(grantee);
    }
    // Funções da linha de base sem search_path: só gatilhos SECURITY INVOKER, e a C4 fixa o
    // search_path de cada um (ALTER FUNCTION ... SET search_path).
    const withoutPath = functions.filter((fn) => !/\n {4}SET search_path TO /u.test(fn.body)).map((fn) => functionName(fn.qualified)).sort();
    for (const name of withoutPath) expect(c4, name).toContain(`ALTER FUNCTION ${name}() SET search_path TO 'pg_catalog', 'public';`);
    expect(withoutPath).toEqual([
      'public.enforce_business_unit_company_scope',
      'public.enforce_developer_api_key_audit_scope_match',
      'public.enforce_evolution_tenant_company_scope',
      'public.enforce_external_identity_scope_match',
      'public.enforce_fiscal_audit_scope',
      'public.enforce_integration_audit_connection_scope',
      'public.enforce_integration_tenant_company_scope',
    ]);
    for (const fn of functions.filter((f) => withoutPath.includes(functionName(f.qualified)))) {
      expect(fn.body).toMatch(/RETURNS trigger/u);
      expect(fn.body).not.toMatch(/SECURITY DEFINER/u);
    }

    // Funções novas da C4: search_path fixo; sem PUBLIC e, quando concedidas, só para a aplicação.
    const c4Functions = [...c4.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION ([\w.]+\([^)]*\)) RETURNS[\s\S]*?\n {4}AS \$/gmu)];
    expect(c4Functions.map((match) => match[1]!.replace(/\(.*$/u, '')).sort()).toEqual([
      'dz23_api.list_platform_evolution_instances', 'dz23_api.platform_ai_memory_audit_modules',
      'dz23_api.platform_ai_memory_audit_recent', 'dz23_api.platform_ai_memory_audit_summary',
      'dz23_api.purge_expired_integration_oauth_states', 'dz23_private.reject_audit_mutation',
      'public.cleanup_operational_test_user',
    ]);
    for (const match of c4Functions) {
      expect(match[0], match[1]).toMatch(/\n {4}SET search_path TO 'pg_catalog'\n/u);
      expect(c4, match[1]).toContain(`REVOKE ALL ON FUNCTION ${match[1]} FROM PUBLIC;`);
      const grantees = [...c4.matchAll(new RegExp(`^GRANT ALL ON FUNCTION ${match[1]!.replace(/[.()$*+?[\]^{}|\\]/gu, '\\$&')} TO (\\w+);$`, 'gmu'))].map((grant) => grant[1]);
      for (const grantee of grantees) expect(grantee, match[1]).toBe('dz23_app');
    }
    // Reforço da C2: o gatilho SECURITY DEFINER da trilha de atividade não é chamável por PUBLIC.
    expect(c4).toContain('REVOKE ALL ON FUNCTION public.record_workspace_activity() FROM PUBLIC;');
  });

  it('F0-20: nenhum papel de execução tem privilégio direto em dz23_api.users', () => {
    expect(tableGrants.filter((grant) => /^(dz23_api|public)\.users$/u.test(grant.table))).toEqual([]);
    expect(sql).not.toMatch(/^GRANT [^\n]* ON TABLE (dz23_api|public)\.users TO /mu);
    expect(policiesOn('dz23_api.users')).toEqual([]);
    const block = sql.slice(sql.indexOf('DO $users_boundary$'), sql.indexOf('$users_boundary$;'));
    expect(block).toContain('REVOKE ALL PRIVILEGES ON TABLE dz23_api.users FROM PUBLIC');
    expect(block).toContain("REVOKE ALL PRIVILEGES ON TABLE dz23_api.users FROM %I");
    expect(block).toContain("REVOKE MAINTAIN ON TABLE dz23_api.users FROM %I");
    expect(block).toMatch(/REVOKE SELECT \(%1\$s\), INSERT \(%1\$s\), UPDATE \(%1\$s\), REFERENCES \(%1\$s\) ON TABLE dz23_api\.users FROM PUBLIC/u);
    expect(block).toMatch(/REVOKE SELECT \(%1\$s\), INSERT \(%1\$s\), UPDATE \(%1\$s\), REFERENCES \(%1\$s\) ON TABLE dz23_api\.users FROM %2\$I/u);
    expect(block).toContain("'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN'");
    expect(block).toContain("has_any_column_privilege(role_name, 'dz23_api.users', 'SELECT, INSERT, UPDATE, REFERENCES')");
    expect(block).toContain('DZ23_USERS_DIRECT_PRIVILEGE_REMAINS');
    for (const role of runtimeRoles) expect(block).toContain(`'${role}'`);
    // F0-C4: has_*_privilege não enxerga privilégio obtido por SET ROLE numa filiação INHERIT
    // FALSE; por isso a C4 exige filiação zero dos papéis de execução e falha fechado.
    const membership = c4.slice(c4.indexOf('DO $runtime_membership$'), c4.indexOf('$runtime_membership$;'));
    expect(membership).toContain('pg_catalog.pg_auth_members');
    expect(membership).toContain('DZ23_RUNTIME_ROLE_MEMBERSHIP_FORBIDDEN');
    for (const role of runtimeRoles) expect(membership).toContain(`'${role}'`);
  });

  it('mantém o fluxo de conta: RPCs de identidade, outbox do worker e cadastro de credencial', () => {
    for (const fn of ['lookup_user_by_email(p_email text)', 'lookup_user_by_id(p_user_id text)']) {
      expect(sql).toContain(`GRANT ALL ON FUNCTION public.${fn} TO dz23_app;`);
      expect(sql).toContain(`GRANT ALL ON FUNCTION public.${fn} TO dz23_scheduler;`);
    }
    for (const fn of ['create_pending_user', 'activate_pending_user', 'update_active_user_profile']) {
      expect(sql).toMatch(new RegExp(`^GRANT ALL ON FUNCTION public\\.${fn}\\([^)]*\\) TO dz23_app;$`, 'mu'));
      expect(sql).not.toMatch(new RegExp(`^GRANT ALL ON FUNCTION public\\.${fn}\\([^)]*\\) TO dz23_scheduler;$`, 'mu'));
    }
    expect(sql).toContain('CREATE TABLE dz23_api.auth_password_reset_request_outbox (');
    expect(sql).toContain('GRANT INSERT ON TABLE dz23_api.auth_password_reset_request_outbox TO dz23_app;');
    expect(sql).toContain('GRANT USAGE ON SCHEMA dz23_api TO dz23_scheduler;');
    const registration = policiesOn('public.user_credentials').find((policy) => policy.includes('user_credentials_registration_insert'));
    expect(registration).toBeDefined();
    expect(registration).toMatch(/FOR INSERT TO dz23_migrator WITH CHECK/u);
    expect(registration).toContain("(users.status = 'pending'::text)");
    expect(sql).toContain('DZ23_ACCOUNT_FLOW_OUTBOX_GRANTS_REQUIRED');
    expect(sql).toContain('DZ23_ACCOUNT_FLOW_REGISTRATION_POLICY_REQUIRED');
    // Inventário da plataforma: só por função, nunca SELECT amplo.
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() FROM PUBLIC;');
    expect(sql).toContain('GRANT ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() TO dz23_app;');
  });

  it('aceita no banco exatamente os valores do domínio', () => {
    const check = (name: string) => {
      const line = sql.split('\n').find((candidate) => candidate.includes(`CONSTRAINT ${name} CHECK`));
      expect(line, name).toBeDefined();
      return [...line!.matchAll(/'([a-z0-9_.-]+)'::text/gu)].map((match) => match[1]!);
    };
    expect(check('operational_onboarding_business_type_check').sort()).toEqual([...businessTypeIds].sort());
    expect(check('document_audit_events_action_check')).toEqual(expect.arrayContaining([
      'document.upload_reserved', 'document.upload_url_issued', 'document.created', 'document.deleted',
      'document.share_created', 'document.share_accessed', 'document.share_revoked',
    ]));
    expect(check('fiscal_audit_events_operation_check')).toEqual(expect.arrayContaining([
      'issue', 'consult', 'cancel', 'certificate_upload', 'import_received', 'download_artifact',
    ]));
    expect(check('integration_connection_audit_events_operation_check')).toContain('sync_tracking');
    // A trilha de atividade dos registros vem só do gatilho do banco.
    expect(sql).toContain('CREATE TRIGGER trg_workspace_activity AFTER INSERT OR DELETE OR UPDATE ON public.workspace_records FOR EACH ROW EXECUTE FUNCTION public.record_workspace_activity();');
  });

  it('preserva os contratos estruturais que os testes das migrações antigas conferiam', () => {
    const required: Record<string, string[]> = {
      // application-role-rls-grants: privilégio mínimo e auditoria imutável
      grants: [
        'GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.workspace_records TO dz23_app;',
        'GRANT SELECT ON TABLE public.workspace_activity_events TO dz23_app;',
        'GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_assets TO dz23_app;',
        'GRANT SELECT,INSERT ON TABLE public.tenant_asset_audit_events TO dz23_app;',
        'GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_branding TO dz23_app;',
        'GRANT SELECT,INSERT ON TABLE public.tenant_branding_audit_events TO dz23_app;',
        // operational-onboarding-runtime-privileges: sem DELETE no cadastro do checkout
        'GRANT SELECT,INSERT,UPDATE ON TABLE public.billing_onboarding_requests TO dz23_app;',
        // provider-webhook-evidence: a API só escreve, o verificador só lê
        'GRANT INSERT ON TABLE public.provider_webhook_evidence TO dz23_app;',
        'GRANT SELECT ON TABLE public.provider_webhook_evidence TO dz23_rotation_verifier;',
        // rotation-attestation e sofia-forget: append-only
        'GRANT SELECT,INSERT ON TABLE public.secret_rotation_attestations TO dz23_app;',
        'GRANT SELECT,INSERT ON TABLE public.sofia_forget_audit_events TO dz23_app;',
      ],
      // business-units, inventory, inbox-outbound-media: chaves compostas pelo escopo
      scope: [
        'FOREIGN KEY (tenant_id, company_id, business_unit_id)',
        'EXECUTE FUNCTION public.enforce_business_unit_company_scope()',
        'FOREIGN KEY (tenant_id, company_id, media_asset_id)',
        'CREATE TABLE public.inventory_stock_balances (',
        'inventory_stock_movements_unit_values_consistent',
      ],
      // deployment-plan-persistence: ciclo de vida e idempotência
      deployment: ['CREATE TABLE public.deployment_plans (', 'UNIQUE (tenant_id, company_id, plan_id)', "'APPLYING'::text", "input_hash ~ '^[0-9a-f]{64}$'"],
      // inbox-foundation, omnichannel*: deduplicação, versão e lease do outbox
      inbox: [
        'UNIQUE (tenant_id, company_id, channel, provider_conversation_id)',
        'UNIQUE (tenant_id, company_id, conversation_id, provider_message_id)',
        'UNIQUE (tenant_id, company_id, channel, provider_event_id)',
        'version bigint DEFAULT 1 NOT NULL',
        'CREATE UNIQUE INDEX idx_inbox_delivery_status_correlation',
        'lease_token uuid',
        'dz23_private.enforce_inbox_message_media_asset()',
      ],
      // niche-onboarding: recibo do onboarding e auditoria append-only
      onboarding: ['activated_modules jsonb', 'unavailable_modules jsonb', 'niche_package jsonb', 'BEFORE DELETE OR UPDATE ON public.operational_onboarding_audit_events'],
      // rotation-attestation, provider-webhook-evidence: evidência imutável
      evidence: ['BEFORE DELETE OR UPDATE ON public.secret_rotation_attestations', 'provider webhook evidence is append only'],
      // database-rls-workspace, user-credentials-scope, federated-identity-scope, cleanup-*
      policies: [
        'CREATE POLICY workspace_records_tenant_scope ON public.workspace_records',
        'CREATE POLICY workspace_activity_events_tenant_read ON public.workspace_activity_events',
        'CREATE POLICY workspace_activity_events_migrator_write ON public.workspace_activity_events',
        "current_setting('dz23.credential_user_id'::text, true)",
        "current_setting('dz23.federated_subject'::text, true)",
        'CREATE POLICY user_credentials_migrator ON public.user_credentials TO dz23_migrator USING (true) WITH CHECK (true);',
      ],
      // scheduler-lease
      scheduler: ['CREATE TABLE public.scheduler_leases ('],
    };
    for (const [group, needles] of Object.entries(required)) {
      for (const needle of needles) expect(sql, `${group}: ${needle}`).toContain(needle);
    }
    // A política de limpeza E2E nunca vale para PUBLIC nem para a tabela de usuários (RPC-only).
    const cleanup = policies.filter((policy) => policy.name === 'operational_e2e_cleanup');
    expect(cleanup.length).toBeGreaterThan(5);
    for (const policy of cleanup) {
      expect(policy.text).toMatch(/ TO dz23_migrator /u);
      expect(policy.table).not.toBe('dz23_api.users');
    }
    // Federação de identidade: a política usa o sujeito federado da transação (acima); as tabelas
    // external_* ganharam RLS por inquilino na C4.
    // Limpeza de fixture de teste desativa, não apaga.
    for (const fn of functions.filter((f) => /^dz23_api\.cleanup_operational_test_fixture/u.test(f.qualified))) {
      expect(fn.body, fn.qualified).not.toMatch(/DELETE\s+FROM|TRUNCATE/iu);
    }
    // Inventário da plataforma não expõe contato nem credencial.
    const inventory = functions.find((f) => f.qualified === 'dz23_api.list_platform_tenant_inventory()');
    expect(inventory?.body).toBeDefined();
    expect(inventory!.body.slice(inventory!.body.indexOf('AS $'))).not.toMatch(/email|phone|credential|password|membership/iu);
    // Resolvedores de login só listam vínculos ativos DO PRÓPRIO usuário (e, para empresas, do inquilino pedido).
    for (const name of ['public.list_login_tenants', 'public.list_login_companies']) {
      const fn = functions.find((f) => functionName(f.qualified) === name);
      expect(fn?.body, name).toMatch(/status = 'active'/u);
      expect(fn?.body, name).toMatch(/WHERE membership\.user_id = p_user_id\n/u);
      expect(fn?.body, name).toMatch(/LANGUAGE sql STABLE SECURITY DEFINER\n {4}SET search_path TO 'pg_catalog'\n/u);
    }
    expect(functions.find((f) => functionName(f.qualified) === 'public.list_login_tenants')?.qualified).toBe('public.list_login_tenants(p_user_id text)');
    expect(functions.find((f) => functionName(f.qualified) === 'public.list_login_companies')?.qualified).toBe('public.list_login_companies(p_user_id text, p_tenant_id text)');
    expect(functions.find((f) => functionName(f.qualified) === 'public.list_login_companies')?.body).toContain('AND membership.tenant_id = p_tenant_id');
    // Limpeza do usuário E2E (C4) com as mesmas guardas da versão _scoped.
    const cleanupUser = c4.slice(c4.indexOf('CREATE OR REPLACE FUNCTION public.cleanup_operational_test_user'), c4.indexOf('$_$;'));
    expect(cleanupUser).toContain('FOR UPDATE;');
    expect(cleanupUser).toContain("RAISE EXCEPTION 'operational E2E user required'");
    expect(cleanupUser).toContain("RAISE EXCEPTION 'operational E2E user has non-fixture memberships'");
    expect(cleanupUser).toContain("tenant.slug !~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'");
    expect(cleanupUser).toContain("company.slug !~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'");
    expect(cleanupUser).not.toMatch(/DELETE\s+FROM|TRUNCATE/iu);
  });

  it('não cita nenhum padrão proibido pelo guarda de escopo', async () => {
    const config = await import(pathToFileURL(fileURLToPath(new URL('../../scripts/product-scope.config.mjs', import.meta.url))).href) as {
      FORBIDDEN_PATTERNS: Array<{ id: string; regex: RegExp }>;
    };
    const hits = sql.split('\n').flatMap((line, index) => config.FORBIDDEN_PATTERNS
      .filter((pattern) => pattern.regex.test(line))
      .map((pattern) => `${index + 1} [${pattern.id}]`));
    expect(hits).toEqual([]);
  });

  // F0-B8: o esquema conferido inclui as migrações para a frente (não só a linha de base e a C4).
  it('o esquema lido inclui todas as migrações para a frente, em ordem', () => {
    let cursor = schema.indexOf(c4);
    expect(cursor).toBeGreaterThan(0);
    for (const file of FORWARD_MIGRATIONS) {
      const text = readFileSync(new URL(file, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
      const at = schema.indexOf(text, cursor);
      expect(at, file).toBeGreaterThan(cursor);
      cursor = at;
    }
  });
});
