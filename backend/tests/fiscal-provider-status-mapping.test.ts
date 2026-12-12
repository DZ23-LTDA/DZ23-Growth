import { describe, expect, it } from 'vitest';

import {
  CANONICAL_FISCAL_STATUSES,
  assertEnvironmentAuthority,
  authorityFor,
  isLegallyValid,
  isValidAccessKey,
  mapProviderStatus,
  type CanonicalFiscalStatus,
  type DocumentKind,
  type FiscalEnvironment,
  type FiscalProviderId,
  type ProviderOutcome,
} from '../api/src/fiscal/providers/index.js';
import { accessKeyCheckDigit } from '../shared/src/fiscal-keys.js';

/*
 * F4-D1: mapeamento das respostas do provedor para o estado canônico da nota.
 *
 * Regra (REQ-F4-031): "autorizada" só sai com status explícito de autorização E protocolo E chave de
 * acesso válida (NF-e/NFC-e), número + código de verificação (NFS-e municipal) ou chave de 50 + número + data
 * (NFS-e Nacional, FIX-O5). Tudo o que não prova a
 * autorização vira "processando" ou "situacao_incerta" — nunca "accepted" = autorizada.
 *
 * Os corpos abaixo são SINTETICOS e seguem os exemplos da documentação pública da Focus NFe baixada na K1
 * (evidencias/F04/K1/fontes/focus-doc-api: reference_consultar_nfe.md, reference_consultar_nfse.md,
 * reference_consultar_nfse_nacional.md, reference_emitir_nfce.md, reference_cancelar_nfce.md). Os códigos
 * SEFAZ (100/150 autorizado, 110/301/302/303 denegado, nProt de 15 dígitos, DV módulo 11 da chave) vêm do
 * MOC 7.0 (evidencias/F04/K1/fontes/nfe-moc-7.0, itens 2.2.6.2, 4.3.5 e 5.2).
 */

// Chaves SINTETICAS com DV módulo 11 correto (CNPJ 11.222.333/0001-81, UF 35, 12/2026).
const NFE_KEY = '35261211222333000181550010000001231123456780';
const NFCE_KEY = '35261211222333000181650010000004561123456780';
const NFCE_OFFLINE_KEY = '35261211222333000181650010000004579123456783';
const NFE_KEY_BAD_DV = '35261211222333000181550010000001231123456781';
// FIX-O1: chaves SINTETICAS de emitente com CNPJ alfanumérico (12ABC34501DE35), DV pela NT Conjunta 2025.001 §5
// (cada caractere = ASCII − 48, módulo 11).
const NFE_KEY_ALFA = '35261212ABC34501DE35550010000001231123456781';
const NFCE_KEY_ALFA = '35261212ABC34501DE35650010000001231123456784';
const NFE_KEY_ALFA_BAD_DV = '35261212ABC34501DE35550010000001231123456782';
// F4-D1b: chave SINTETICA de CT-e (modelo 57), DV pela regra da A6.
const CTE_KEY_BASE = '3526121122233300018157001000000123112345678';
const CTE_KEY = `${CTE_KEY_BASE}${accessKeyCheckDigit(CTE_KEY_BASE)}`;
const AUTH_PROTOCOL = '135260000012345';
const CANCEL_PROTOCOL = '135260000067890';
// FIX-O5: chave SINTETICA de NFS-e Nacional (XSD v1.02 `TSChaveNFSe`, 50 posições): município 3550308, ambiente
// gerador 2, inscrição CNPJ (2) 11222333000181, número 74798 (13), AAMM 2612, código 123456789 e DV.
const NFSEN_KEY = `355030822${'11222333000181'}${'74798'.padStart(13, '0')}26121234567893`;
// Formatos do exemplo "Autorizada" de reference_consultar_nfse_nacional.md (K1): a chave vem no parâmetro `chave` da
// `url` do portal nacional e no nome do arquivo `NFS{chave}-nfse.xml`.
const nfsenUrl = (key: string) => `https://www.nfse.gov.br/consultapublica/?tpc=1&chave=${key}`;
const nfsenXmlPath = (key: string) => `/arquivos/11222333000181_1/202612/XMLsNFSe/NFS${key}-nfse.xml`;

function focusNfsenAuthorized(patch: Record<string, unknown> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    cnpj_prestador: '11222333000181', ref: 'SINTETICO-ref-0001', numero_rps: '1', serie_rps: '1', tipo_rps: '1',
    status: 'autorizado', numero: '74798', codigo_verificacao: 'ABC123', data_emissao: '2026-12-10T11:25:14-03:00',
    url: nfsenUrl(NFSEN_KEY), caminho_xml_nota_fiscal: nfsenXmlPath(NFSEN_KEY), ...patch,
  };
  for (const [field, value] of Object.entries(body)) if (value === undefined) delete body[field];
  return body;
}

type Row = {
  name: string;
  provider: FiscalProviderId;
  type: DocumentKind;
  httpStatus: number;
  environment: FiscalEnvironment;
  raw: Record<string, unknown>;
  expected: CanonicalFiscalStatus;
  rejection?: { code: string; message: string };
};

const SINTETICO = { ref: 'SINTETICO-ref-0001', cnpj_emitente: '11222333000181' };

const rows: Row[] = [
  {
    name: 'NF-e autorizada com status, protocolo e chave válida → autorizada',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', mensagem_sefaz: 'Autorizado o uso da NF-e', chave_nfe: `NFe${NFE_KEY}`, numero: '123', serie: '1', protocolo: AUTH_PROTOCOL },
    expected: 'autorizada',
  },
  {
    name: 'NF-e autorizada com protocolo só em protocolo_nota_fiscal (completa=1) → autorizada',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'producao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, protocolo_nota_fiscal: { ambiente: '1', chave_nfe: NFE_KEY, numero_protocolo: AUTH_PROTOCOL, status: '100' } },
    expected: 'autorizada',
  },
  {
    name: 'NF-e "autorizado fora de prazo" (cStat 150) com protocolo e chave → autorizada',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '150', chave_nfe: `NFe${NFE_KEY}`, protocolo: AUTH_PROTOCOL },
    expected: 'autorizada',
  },
  {
    name: 'status autorizado sem protocolo → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, numero: '123' },
    expected: 'situacao_incerta',
  },
  {
    name: 'status autorizado sem chave de acesso → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'status autorizado com chave de DV errado → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY_BAD_DV}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O1: NF-e autorizada de emitente com CNPJ alfanumérico + protocolo de 15 dígitos → autorizada',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, cnpj_emitente: '12ABC34501DE35', status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY_ALFA}`, protocolo: AUTH_PROTOCOL },
    expected: 'autorizada',
  },
  {
    name: 'FIX-O1: NFC-e autorizada de emitente com CNPJ alfanumérico + protocolo de 15 dígitos → autorizada',
    provider: 'focus_nfe', type: 'nfce', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, cnpj_emitente: '12ABC34501DE35', status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFCE_KEY_ALFA}`, protocolo: AUTH_PROTOCOL },
    expected: 'autorizada',
  },
  {
    name: 'FIX-O1: chave alfanumérica com DV errado → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, cnpj_emitente: '12ABC34501DE35', status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY_ALFA_BAD_DV}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'NF-e autorizada com chave de NFC-e (modelo 65) → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFCE_KEY}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'protocolo fora do formato de 15 dígitos → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, protocolo: 'PROTO-SINTETICO' },
    expected: 'situacao_incerta',
  },
  {
    name: 'status autorizado com cStat SEFAZ contraditório (225) → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '225', chave_nfe: `NFe${NFE_KEY}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'autorização de produção (ambiente 1) lida em homologação → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, protocolo_nota_fiscal: { ambiente: '1', numero_protocolo: AUTH_PROTOCOL } },
    expected: 'situacao_incerta',
  },
  {
    name: 'autorização de homologação (ambiente 2) lida em produção → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'producao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, protocolo_nota_fiscal: { ambiente: '2', numero_protocolo: AUTH_PROTOCOL } },
    expected: 'situacao_incerta',
  },
  {
    name: 'simulador dizendo "produção" (ambiente 1) → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'simulacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, protocolo_nota_fiscal: { ambiente: '1', numero_protocolo: AUTH_PROTOCOL } },
    expected: 'situacao_incerta',
  },
  {
    name: 'NFC-e autorizada com protocolo e chave modelo 65 → autorizada',
    provider: 'focus_nfe', type: 'nfce', httpStatus: 201, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFCE_KEY}`, numero: '456', serie: '1', protocolo: AUTH_PROTOCOL },
    expected: 'autorizada',
  },
  {
    name: 'NFC-e em contingência offline ainda não efetivada → em_contingencia',
    provider: 'focus_nfe', type: 'nfce', httpStatus: 201, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFCE_OFFLINE_KEY}`, protocolo: AUTH_PROTOCOL, contingencia_offline: true, contingencia_offline_efetivada: false },
    expected: 'em_contingencia',
  },
  {
    name: 'NFC-e em contingência já efetivada na SEFAZ com protocolo → autorizada',
    provider: 'focus_nfe', type: 'nfce', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFCE_OFFLINE_KEY}`, protocolo: AUTH_PROTOCOL, contingencia_offline: true, contingencia_offline_efetivada: true },
    expected: 'autorizada',
  },
  {
    name: 'processando_autorizacao → processando',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'processando_autorizacao' },
    expected: 'processando',
  },
  {
    name: '202 sem status → processando',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 202, environment: 'homologacao',
    raw: {},
    expected: 'processando',
  },
  {
    name: 'corpo vazio 200 → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: {},
    expected: 'situacao_incerta',
  },
  {
    name: 'status "accepted" (fallback antigo) → situacao_incerta, nunca autorizada',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { status: 'accepted', chave_nfe: `NFe${NFE_KEY}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'status não documentado ("autorizada", com "a") → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { status: 'autorizada', chave_nfe: `NFe${NFE_KEY}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'erro_autorizacao → rejeitada com código e motivo da SEFAZ',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'erro_autorizacao', status_sefaz: '598', mensagem_sefaz: 'Rejeição: Total da NF difere do somatório dos valores que compõe o valor total da NF' },
    expected: 'rejeitada',
    rejection: { code: '598', message: 'Rejeição: Total da NF difere do somatório dos valores que compõe o valor total da NF' },
  },
  {
    name: 'erro_autorizacao de NFS-e → rejeitada com o código da lista de erros',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'erro_autorizacao', erros: [{ codigo: 'E0014', mensagem: 'Conjunto de Série e Número já existe (SINTETICO).' }] },
    expected: 'rejeitada',
    rejection: { code: 'E0014', message: 'Conjunto de Série e Número já existe (SINTETICO).' },
  },
  {
    name: 'erro_autorizacao por duplicidade (cStat 204) → situacao_incerta (a nota original pode existir)',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'erro_autorizacao', status_sefaz: '204', mensagem_sefaz: 'Rejeição: Duplicidade de NF-e' },
    expected: 'situacao_incerta',
  },
  {
    name: 'uso denegado (cStat 302) → denegada',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'erro_autorizacao', status_sefaz: '302', mensagem_sefaz: 'Uso Denegado: Irregularidade fiscal do destinatário' },
    expected: 'denegada',
    rejection: { code: '302', message: 'Uso Denegado: Irregularidade fiscal do destinatário' },
  },
  {
    name: 'NFS-e Nacional "negado" → denegada',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'negado' },
    expected: 'denegada',
  },
  {
    name: 'NFS-e autorizada com número e código de verificação → autorizada',
    provider: 'focus_nfe', type: 'nfse', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', numero: '1', codigo_verificacao: 'ABC123' },
    expected: 'autorizada',
  },
  {
    name: 'NFS-e autorizada sem código de verificação → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'autorizado', numero: '1' },
    expected: 'situacao_incerta',
  },
  // FIX-O5: NFS-e Nacional pela Focus só vira autorizada com a prova do catálogo (`chave50_dhproc`): chave de 50
  // posições (a Focus a devolve dentro de `url` e no nome de `caminho_xml_nota_fiscal`) + número + data (`data_emissao`).
  {
    name: 'FIX-O5: NFS-e Nacional com número e código de verificação mas SEM chave de 50 → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: { ...SINTETICO, status: 'autorizado', numero: '74798', codigo_verificacao: 'ABC123', data_emissao: '2026-12-10T11:25:14-03:00' },
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave de 50 válida (url + XML) + número + data → autorizada',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized(),
    expected: 'autorizada',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave só na url (sem caminho do XML) → autorizada',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'homologacao',
    raw: focusNfsenAuthorized({ caminho_xml_nota_fiscal: undefined }),
    expected: 'autorizada',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave de 50 malformada (letra no bloco numérico) → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ url: nfsenUrl(`${NFSEN_KEY.slice(0, 30)}A${NFSEN_KEY.slice(31)}`), caminho_xml_nota_fiscal: undefined }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave de 49 posições → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ url: nfsenUrl(NFSEN_KEY.slice(0, 49)), caminho_xml_nota_fiscal: undefined }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave de NF-e (44) no lugar da de 50 → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ url: nfsenUrl(NFE_KEY), caminho_xml_nota_fiscal: undefined }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave da url diferente da do XML → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ caminho_xml_nota_fiscal: nfsenXmlPath(`${NFSEN_KEY.slice(0, 49)}8`) }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave válida mas SEM data (data_emissao) → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ data_emissao: undefined }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com data ilegível → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ data_emissao: 'ontem' }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional com chave válida mas SEM número → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ numero: undefined }),
    expected: 'situacao_incerta',
  },
  {
    name: 'FIX-O5: NFS-e Nacional de homologação (ambiente 2) lida em produção → situacao_incerta',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'producao',
    raw: focusNfsenAuthorized({ protocolo_nota_fiscal: { ambiente: '2' } }),
    expected: 'situacao_incerta',
  },
  {
    name: 'cancelado sem protocolo do evento → cancelamento_pendente',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'cancelado', status_sefaz: '135', mensagem_sefaz: 'Evento registrado e vinculado a NF-e', chave_nfe: `NFe${NFE_KEY}` },
    expected: 'cancelamento_pendente',
  },
  {
    name: 'cancelado com protocolo do evento → cancelada',
    provider: 'focus_nfe', type: 'nfce', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'cancelado', status_sefaz: '135', mensagem_sefaz: 'Evento registrado e vinculado a NF-e', numero_protocolo: CANCEL_PROTOCOL },
    expected: 'cancelada',
  },
  // FIX-O5 (varredura): a Focus não documenta prova do evento de cancelamento da NFS-e (o cancelamento devolve só
  // {status: "cancelado"}; reference_cancelar_nfse*.md). `numero_protocolo` solto não é a prova do catálogo.
  {
    name: 'FIX-O5: NFS-e municipal "cancelado" com numero_protocolo não documentado → cancelamento_pendente',
    provider: 'focus_nfe', type: 'nfse', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'cancelado', numero: '1', codigo_verificacao: 'ABC123', numero_protocolo: 'qualquer-texto' },
    expected: 'cancelamento_pendente',
  },
  {
    name: 'FIX-O5: NFS-e Nacional "cancelado" com numero_protocolo não documentado → cancelamento_pendente',
    provider: 'focus_nfe', type: 'nfse_nacional', httpStatus: 200, environment: 'homologacao',
    raw: { ...focusNfsenAuthorized(), status: 'cancelado', numero_protocolo: '1' },
    expected: 'cancelamento_pendente',
  },
  {
    name: 'cancelado com cStat contraditório (573) → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'cancelado', status_sefaz: '573', numero_protocolo: CANCEL_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'erro_cancelamento na consulta → situacao_incerta (reconsultar)',
    provider: 'focus_nfe', type: 'nfse', httpStatus: 200, environment: 'homologacao',
    raw: { ...SINTETICO, status: 'erro_cancelamento', erros: [{ codigo: 'V999', mensagem: 'Erro SINTETICO' }] },
    expected: 'situacao_incerta',
  },
  {
    name: '400 requisicao_invalida → erro_envio (o provedor recusou o pedido, nada foi à autoridade)',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 400, environment: 'homologacao',
    raw: { codigo: 'requisicao_invalida', mensagem: 'Parâmetro inválido (SINTETICO).' },
    expected: 'erro_envio',
    rejection: { code: 'requisicao_invalida', message: 'Parâmetro inválido (SINTETICO).' },
  },
  {
    name: '404 nao_encontrado → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 404, environment: 'homologacao',
    raw: { codigo: 'nao_encontrado', mensagem: 'Nota fiscal não encontrada.' },
    expected: 'situacao_incerta',
  },
  {
    name: '500 do provedor → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 500, environment: 'homologacao',
    raw: { mensagem: 'erro interno' },
    expected: 'situacao_incerta',
  },
  {
    name: 'HTTP de erro com corpo dizendo "autorizado" → situacao_incerta',
    provider: 'focus_nfe', type: 'nfe', httpStatus: 500, environment: 'homologacao',
    raw: { status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${NFE_KEY}`, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
  {
    name: 'open_notas_br sem vocabulário documentado ainda: "autorizado" → situacao_incerta',
    provider: 'open_notas_br', type: 'nfse_nacional', httpStatus: 200, environment: 'homologacao',
    raw: { status: 'autorizado', numero: '1', codigo_verificacao: 'ABC123' },
    expected: 'situacao_incerta',
  },
  // F4-D1b (DEC-69): vocabulário v2 do open_notas_br (ONB-030) com o bloco `prova` (ONB-031/032).
  {
    name: 'D1b: open_notas_br v2 NF-e "autorizado" com prova completa (cStat, nProt 15, chave 55, tpAmb, dhRecbto) → autorizada',
    provider: 'open_notas_br', type: 'nfe', httpStatus: 200, environment: 'homologacao',
    raw: { estado: 'autorizado', ambiente: 'homologacao', autoridade: 'sefaz', prova: { cStat: '100', nProt: AUTH_PROTOCOL, chave: NFE_KEY, tpAmb: '2', dhRecbto: '2026-12-10T10:00:00-03:00' } },
    expected: 'autorizada',
  },
  {
    name: 'D1b: open_notas_br v2 CT-e "autorizado" com chave de NF-e (modelo 55) → situacao_incerta',
    provider: 'open_notas_br', type: 'cte', httpStatus: 200, environment: 'homologacao',
    raw: { estado: 'autorizado', prova: { cStat: '100', nProt: AUTH_PROTOCOL, chave: NFE_KEY, tpAmb: '2', dhRecbto: '2026-12-10T10:00:00-03:00' } },
    expected: 'situacao_incerta',
  },
  {
    name: 'D1b: open_notas_br v2 CT-e "autorizado" com chave modelo 57 e protocolo de 15 dígitos → autorizada',
    provider: 'open_notas_br', type: 'cte', httpStatus: 200, environment: 'homologacao',
    raw: { estado: 'autorizado', prova: { cStat: '100', nProt: AUTH_PROTOCOL, chave: CTE_KEY, tpAmb: '2', dhRecbto: '2026-12-10T10:00:00-03:00' } },
    expected: 'autorizada',
  },
  {
    name: 'D1b: open_notas_br v2 "recebido" → enviando',
    provider: 'open_notas_br', type: 'mdfe', httpStatus: 201, environment: 'homologacao',
    raw: { estado: 'recebido' },
    expected: 'enviando',
  },
  {
    name: 'D1b: open_notas_br v2 "rejeitado" → rejeitada com cStat e xMotivo literais da autoridade',
    provider: 'open_notas_br', type: 'nfe', httpStatus: 201, environment: 'homologacao',
    raw: { estado: 'rejeitado', rejeicao: { cStat: '598', xMotivo: 'Rejeição: Total da NF difere do somatório (SINTETICO)' } },
    expected: 'rejeitada',
    rejection: { code: '598', message: 'Rejeição: Total da NF difere do somatório (SINTETICO)' },
  },
  {
    name: 'D1b: Focus com tipo CT-e (modelo que ela não emite) → situacao_incerta',
    provider: 'focus_nfe', type: 'cte', httpStatus: 200, environment: 'homologacao',
    raw: { status: 'autorizado', status_sefaz: '100', chave_nfe: CTE_KEY, protocolo: AUTH_PROTOCOL },
    expected: 'situacao_incerta',
  },
];

describe('F4-D1 mapProviderStatus: tabela de mapeamento de status', () => {
  it('a tabela cobre pelo menos 15 linhas', () => {
    expect(rows.length).toBeGreaterThanOrEqual(15);
  });

  it.each(rows)('$name', ({ provider, type, httpStatus, environment, raw, expected, rejection }) => {
    const result = mapProviderStatus(provider, type, raw, httpStatus, environment);
    expect(result.status).toBe(expected);
    if (rejection) expect(result.rejection).toEqual(rejection);
    if (expected !== 'rejeitada' && expected !== 'denegada' && expected !== 'erro_envio') {
      expect(result.rejection).toBeUndefined();
    }
  });

  it('nenhuma resposta sem prova vira autorizada (varredura de status ao acaso)', () => {
    const suspects = ['accepted', 'ok', 'success', 'sucesso', 'emitida', 'autorizada', 'AUTORIZADO ', 'processado', '100', '', null, 1];
    for (const status of suspects) {
      for (const httpStatus of [200, 201, 202]) {
        const result = mapProviderStatus('focus_nfe', 'nfe', { status, chave_nfe: `NFe${NFE_KEY}` }, httpStatus, 'producao');
        expect(result.status).not.toBe('autorizada');
      }
    }
  });

  it('só devolve estados canônicos', () => {
    for (const row of rows) {
      const { status } = mapProviderStatus(row.provider, row.type, row.raw, row.httpStatus, row.environment);
      expect(CANONICAL_FISCAL_STATUSES).toContain(status);
    }
  });

  it('a mensagem de recusa é limitada (sem despejar o corpo inteiro do provedor)', () => {
    const longMessage = 'x'.repeat(5000);
    const result = mapProviderStatus('focus_nfe', 'nfe', { status: 'erro_autorizacao', status_sefaz: '598', mensagem_sefaz: longMessage }, 200, 'homologacao');
    expect(result.status).toBe('rejeitada');
    expect(result.rejection!.message.length).toBeLessThanOrEqual(500);
  });
});

describe('F4-D1 chave de acesso (MOC 7.0, item 2.2.6.2)', () => {
  it('aceita a chave do exemplo do MOC e a do exemplo da Focus (DV módulo 11)', () => {
    expect(isValidAccessKey('52060433009911002506550120000007800267301615')).toBe(true);
    expect(isValidAccessKey('51260312345678000111558890000015041002168843')).toBe(true);
    expect(isValidAccessKey(NFE_KEY, '55')).toBe(true);
    expect(isValidAccessKey(NFCE_KEY, '65')).toBe(true);
  });

  it('recusa DV errado, tamanho errado, letras e modelo diferente', () => {
    expect(isValidAccessKey(NFE_KEY_BAD_DV)).toBe(false);
    expect(isValidAccessKey(NFE_KEY.slice(0, 43))).toBe(false);
    expect(isValidAccessKey(`${NFE_KEY}0`)).toBe(false);
    expect(isValidAccessKey(`NFe${NFE_KEY}`)).toBe(false);
    expect(isValidAccessKey(NFE_KEY, '65')).toBe(false);
  });

  it('FIX-O1: aceita chave de emitente com CNPJ alfanumérico (NT Conjunta 2025.001 §5) e recusa DV errado e letra fora do CNPJ', () => {
    expect(isValidAccessKey(NFE_KEY_ALFA)).toBe(true);
    expect(isValidAccessKey(NFE_KEY_ALFA, '55')).toBe(true);
    expect(isValidAccessKey(NFCE_KEY_ALFA, '65')).toBe(true);
    expect(isValidAccessKey(NFE_KEY_ALFA, '65')).toBe(false);
    expect(isValidAccessKey(NFE_KEY_ALFA_BAD_DV)).toBe(false);
    expect(isValidAccessKey(NFE_KEY_ALFA.toLowerCase())).toBe(false);
    // Letra fora das 12 posições-base do CNPJ (aqui, no código numérico) nunca vale.
    expect(isValidAccessKey(`${NFE_KEY.slice(0, 40)}A${NFE_KEY.slice(41)}`)).toBe(false);
  });
});

describe('F4-D1 ambiente e autoridade (REQ-F4-032)', () => {
  it('simulador nunca devolve producao: simulação é sempre da autoridade "simulador"', () => {
    for (const type of ['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const) {
      expect(authorityFor(type, 'simulacao')).toBe('simulador');
      expect(authorityFor(type, 'producao')).not.toBe('simulador');
      expect(authorityFor(type, 'homologacao')).not.toBe('simulador');
    }
    expect(() => assertEnvironmentAuthority('producao', 'simulador')).toThrow(/FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH/);
    expect(() => assertEnvironmentAuthority('homologacao', 'simulador')).toThrow(/FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH/);
    expect(() => assertEnvironmentAuthority('simulacao', 'sefaz')).toThrow(/FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH/);
    expect(() => assertEnvironmentAuthority('simulacao', 'simulador')).not.toThrow();
    expect(() => assertEnvironmentAuthority('producao', 'sefaz')).not.toThrow();
  });

  it('autoridade por modelo: SEFAZ para NF-e/NFC-e, prefeitura para NFS-e municipal, Sefin Nacional para NFS-e Nacional', () => {
    expect(authorityFor('nfe', 'producao')).toBe('sefaz');
    expect(authorityFor('nfce', 'homologacao')).toBe('sefaz');
    expect(authorityFor('nfse', 'producao')).toBe('prefeitura');
    expect(authorityFor('nfse_nacional', 'producao')).toBe('sefin_nacional');
  });

  it('só nota autorizada de produção por autoridade real tem valor fiscal (homologação e simulação nunca)', () => {
    const base: ProviderOutcome = {
      status: 'autorizada', providerStatus: 'autorizado', httpStatus: 200, authority: 'sefaz', environment: 'producao',
      accessKey: NFE_KEY, protocol: AUTH_PROTOCOL, raw: {},
    };
    expect(isLegallyValid(base)).toBe(true);
    expect(isLegallyValid({ ...base, environment: 'homologacao' })).toBe(false);
    expect(isLegallyValid({ ...base, environment: 'simulacao', authority: 'simulador' })).toBe(false);
    expect(isLegallyValid({ ...base, authority: 'simulador' })).toBe(false);
    expect(isLegallyValid({ ...base, status: 'processando' })).toBe(false);
    expect(isLegallyValid({ ...base, status: 'cancelada' })).toBe(false);
  });
});
