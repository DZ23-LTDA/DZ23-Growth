import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';

/*
 * R27-A4 (REQ-R27-012): o que o open_notas_br de verdade aceita e recusa em 2026 e em 2027.
 *
 * A prova roda fora do vitest, em `backend/scripts/provas/open-notas-local.mjs` (sobe o emissor numa cópia isolada). Aqui ficam
 * a LINHA DE BASE e a comparação: com `R27_EMISSOR_RESULTADO` apontando para o `resultado.json` de uma rodada nova, o teste
 * acusa cada caso que mudou. Sem a variável, essa comparação aparece como pulada; o resto (contas dos exemplos, trava de pasta e
 * de endereço, julgamento e ponte) roda sempre, sem rede. Dados SINTETICOS.
 */
type Exemplo = { vProd: number; vDesc?: number; vFrete?: number; bcICMS?: number; pICMS?: number; vICMS: number; vBC: number; cbs: number; ppmCbs?: number; uf: number; ppmUf?: number; mun: number; ppmMun?: number; vItem: number };
type Caso = { id: string; modelo: string; norma: string; corpo: Record<string, unknown> };
interface Prova {
  CNPJ_SINTETICO: string;
  EXEMPLOS: Record<string, Exemplo>;
  casosFixos(): Record<string, Caso[]>;
  resumir(status: number, corpo: unknown): string;
  julgar(norma: string, resultado: string): string;
  conferirPasta(pasta: string, emissor: string, raizDz23?: string): string;
  conferirEndereco(url: string): string;
  lerArgumentos(argv: string[]): Record<string, unknown>;
  traduzirParaOEmissor(corpo: unknown, opcoes?: { limpar?: boolean }): Record<string, unknown> & { itens: Array<Record<string, unknown>>; total: Record<string, unknown> };
}

const prova = await import(pathToFileURL(fileURLToPath(new URL('../scripts/provas/open-notas-local.mjs', import.meta.url))).href) as Prova;
const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Rodada de 22/12/2026 no commit abaixo. Mudou para melhor: troque aqui, com a evidência. Mudou para pior: não libere. */
const COMMIT_DA_LINHA_DE_BASE = '042ca7c5b5a0163ff3375caefebd090afdc12857';
const OPENAPI_DA_LINHA_DE_BASE = '288d71d9c58f27d5a4369a242442d4a2a39a4f6b70d612988893fb4df1516b1d';
const LINHA_DE_BASE: Readonly<Record<string, readonly string[]>> = {
  // Aceitos.
  aceito: [
    '0.2026-12-31.nfce.mei.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados', '0.2026-12-31.nfce.simples.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados',
    '0.2026-12-31.nfce.simples.so-CST.com-a-ponte-e-sem-totais-zerados', '0.2026-12-31.nfe.mei.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados',
    '0.2026-12-31.nfe.simples.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados', '0.2026-12-31.nfe.simples.so-CST.com-a-ponte-e-sem-totais-zerados',
    '0.2027-01-04.nfce.mei.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados', '0.2027-01-04.nfce.simples.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados',
    '0.2027-01-04.nfce.simples.so-CST.com-a-ponte-e-sem-totais-zerados', '0.2027-01-04.nfe.mei.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados',
    '0.2027-01-04.nfe.simples.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados', '0.2027-01-04.nfe.simples.so-CST.com-a-ponte-e-sem-totais-zerados',
    '0.2027-04-27.nfce.mei.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados', '0.2027-04-27.nfce.simples.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados',
    '0.2027-04-27.nfe.mei.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados', '0.2027-04-27.nfe.simples.sem-IBSCBS.com-a-ponte-e-sem-totais-zerados',
    '1.2026-12-31.nfce.mei.com-IBSCBS', '1.2026-12-31.nfce.mei.sem-IBSCBS', '1.2026-12-31.nfce.mei.sem-IBSCBS.vItem-e-vNFTot',
    '1.2026-12-31.nfce.mei.sem-PIS-COFINS', '1.2026-12-31.nfce.simples.gIBSCBS-cheio-sem-opcao', '1.2026-12-31.nfce.simples.gTribSN',
    '1.2026-12-31.nfce.simples.gTribSN.vItem-e-vNFTot', '1.2026-12-31.nfce.simples.sem-IBSCBS', '1.2026-12-31.nfce.simples.sem-PIS-COFINS',
    '1.2026-12-31.nfce.simples.so-CST', '1.2026-12-31.nfce.simples.so-CST.vItem-e-vNFTot', '1.2026-12-31.nfe.mei.com-IBSCBS',
    '1.2026-12-31.nfe.mei.sem-IBSCBS', '1.2026-12-31.nfe.mei.sem-IBSCBS.vItem-e-vNFTot', '1.2026-12-31.nfe.simples.gIBSCBS-cheio-sem-opcao',
    '1.2026-12-31.nfe.simples.gTribSN', '1.2026-12-31.nfe.simples.gTribSN.vItem-e-vNFTot', '1.2026-12-31.nfe.simples.sem-IBSCBS',
    '1.2026-12-31.nfe.simples.so-CST', '1.2026-12-31.nfe.simples.so-CST.vItem-e-vNFTot', '1.2027-01-04.nfce.mei.com-IBSCBS',
    '1.2027-01-04.nfce.mei.sem-IBSCBS', '1.2027-01-04.nfce.mei.sem-IBSCBS.vItem-e-vNFTot', '1.2027-01-04.nfce.mei.sem-PIS-COFINS',
    '1.2027-01-04.nfce.simples.gIBSCBS-cheio-sem-opcao', '1.2027-01-04.nfce.simples.gTribSN', '1.2027-01-04.nfce.simples.gTribSN.vItem-e-vNFTot',
    '1.2027-01-04.nfce.simples.sem-IBSCBS', '1.2027-01-04.nfce.simples.sem-PIS-COFINS', '1.2027-01-04.nfce.simples.so-CST',
    '1.2027-01-04.nfce.simples.so-CST.vItem-e-vNFTot', '1.2027-01-04.nfe.mei.com-IBSCBS', '1.2027-01-04.nfe.mei.sem-IBSCBS',
    '1.2027-01-04.nfe.mei.sem-IBSCBS.vItem-e-vNFTot', '1.2027-01-04.nfe.simples.gIBSCBS-cheio-sem-opcao', '1.2027-01-04.nfe.simples.gTribSN',
    '1.2027-01-04.nfe.simples.gTribSN.vItem-e-vNFTot', '1.2027-01-04.nfe.simples.sem-IBSCBS', '1.2027-01-04.nfe.simples.so-CST',
    '1.2027-01-04.nfe.simples.so-CST.vItem-e-vNFTot', '1.2027-04-27.nfce.mei.com-IBSCBS', '1.2027-04-27.nfce.mei.sem-IBSCBS',
    '1.2027-04-27.nfce.mei.sem-IBSCBS.vItem-e-vNFTot', '1.2027-04-27.nfce.mei.sem-PIS-COFINS', '1.2027-04-27.nfce.simples.gTribSN.vItem-e-vNFTot',
    '1.2027-04-27.nfce.simples.sem-IBSCBS', '1.2027-04-27.nfce.simples.sem-PIS-COFINS', '1.2027-04-27.nfce.simples.so-CST.vItem-e-vNFTot',
    '1.2027-04-27.nfe.mei.com-IBSCBS', '1.2027-04-27.nfe.mei.sem-IBSCBS', '1.2027-04-27.nfe.mei.sem-IBSCBS.vItem-e-vNFTot',
    '1.2027-04-27.nfe.simples.gTribSN.vItem-e-vNFTot', '1.2027-04-27.nfe.simples.sem-IBSCBS', '1.2027-04-27.nfe.simples.so-CST.vItem-e-vNFTot',
    '2.2026-12-31.nfe.A26.dhEmi-em-UTC-ainda-31-12', '2.2026-12-31.nfe.A26.sem-vItem', '2.2026-12-31.nfe.A26.vItem-sem-tributo',
    '2.2027-01-04.nfe.E1.sem-vItem.com-PIS-COFINS-08', '2.2027-01-04.nfe.E1.vItem-errado-sem-tributo', '2.2027-01-04.nfe.E2.CBS-aliquota-9',
    '2.2027-01-04.nfe.E4.vCBS-393-na-tolerancia.sem-vItem', '2.2027-01-04.nfe.E4.vCBS-394-fora-da-tolerancia',
    '2.2027-04-27.nfe.E1.vItem-errado-sem-tributo', '3.2027-01-04.PR.so-o-ICMS.sem-vItem', '3.2027-01-04.PR104.so-o-ICMS.sem-vItem',
    '3.2027-01-04.SP.so-o-ICMS.sem-vItem', '4.2026-12-31.nfse.1000.00', '4.2026-12-31.nfse.81.83', '4.2026-12-31.nfse.909.30',
    '4.2027-01-04.nfse.1000.00', '4.2027-01-04.nfse.81.83', '4.2027-01-04.nfse.909.30', '4.2027-04-27.nfse.1000.00', '4.2027-04-27.nfse.81.83',
    '4.2027-04-27.nfse.909.30', '5.2026-12-31.dce.pessoa-fisica', '5.2026-12-31.mdfe', '5.2027-01-04.dce.pessoa-fisica', '5.2027-01-04.mdfe',
    '5.2027-04-27.dce.mei-para-consumidor', '5.2027-04-27.dce.pessoa-fisica', '5.2027-04-27.mdfe', '6.2026-12-31.base.cancelar-fora-do-prazo',
    '6.2026-12-31.base.cancelar-no-prazo', '6.2026-12-31.base.cupom', '6.2026-12-31.base.mei', '6.2026-12-31.base.real', '6.2026-12-31.base.simples',
    '6.2027-01-01.cancelar-NFCe-de-2026.14h-depois', '6.2027-01-01.cancelar-NFe-de-2026.14h-depois', '6.2027-01-04.base.real2027',
    '6.2027-01-04.base.simples2027', '6.2027-01-04.carta-de-correcao-de-2026', '6.2027-01-04.devolucao.de-2026.mei.sem-IBSCBS',
    '6.2027-01-04.devolucao.de-2026.real.sem-IBSCBS.com-PIS-COFINS-08', '6.2027-01-04.devolucao.de-2026.simples.sem-IBSCBS',
    '6.2027-01-04.devolucao.de-2027.real.espelho-2-de-3.sem-vItem', '6.2027-01-04.devolucao.de-2027.simples.espelho-so-CST',
    '6.2027-04-27.carta-de-correcao-de-2026', '6.2027-04-27.devolucao.de-2026.mei.sem-IBSCBS',
    '6.2027-04-27.devolucao.de-2026.real.sem-IBSCBS.com-PIS-COFINS-08', '6.2027-04-27.devolucao.de-2026.simples.sem-IBSCBS',
    '6.2027-04-27.devolucao.de-2027.simples.espelho-so-CST',
  ],
  "formato recusado (19 campos)": [
    '0.2026-12-31.nfce.mei.sem-IBSCBS.como-sai-do-DZ23', '0.2026-12-31.nfce.simples.sem-IBSCBS.como-sai-do-DZ23',
    '0.2026-12-31.nfce.simples.so-CST.como-sai-do-DZ23', '0.2026-12-31.nfe.mei.sem-IBSCBS.como-sai-do-DZ23',
    '0.2026-12-31.nfe.simples.sem-IBSCBS.como-sai-do-DZ23', '0.2026-12-31.nfe.simples.so-CST.como-sai-do-DZ23',
    '0.2027-01-04.nfce.mei.sem-IBSCBS.como-sai-do-DZ23', '0.2027-01-04.nfce.simples.sem-IBSCBS.como-sai-do-DZ23',
    '0.2027-01-04.nfce.simples.so-CST.como-sai-do-DZ23', '0.2027-01-04.nfe.mei.sem-IBSCBS.como-sai-do-DZ23',
    '0.2027-01-04.nfe.simples.sem-IBSCBS.como-sai-do-DZ23', '0.2027-01-04.nfe.simples.so-CST.como-sai-do-DZ23',
    '0.2027-04-27.nfce.mei.sem-IBSCBS.como-sai-do-DZ23', '0.2027-04-27.nfce.simples.sem-IBSCBS.como-sai-do-DZ23',
    '0.2027-04-27.nfce.simples.so-CST.como-sai-do-DZ23', '0.2027-04-27.nfe.mei.sem-IBSCBS.como-sai-do-DZ23',
    '0.2027-04-27.nfe.simples.sem-IBSCBS.como-sai-do-DZ23', '0.2027-04-27.nfe.simples.so-CST.como-sai-do-DZ23',
  ],
  "http_422[extra_forbidden:itens.0.cAtivSN]": [
    '1.2026-12-31.nfce.simples.cAtivSN', '1.2026-12-31.nfce.simples.cAtivSN.gTribSN', '1.2026-12-31.nfce.simples.completo-pela-NT',
    '1.2026-12-31.nfe.simples.cAtivSN', '1.2026-12-31.nfe.simples.cAtivSN.gTribSN', '1.2026-12-31.nfe.simples.completo-pela-NT',
    '1.2027-01-04.nfce.simples.cAtivSN', '1.2027-01-04.nfce.simples.cAtivSN.gTribSN', '1.2027-01-04.nfce.simples.completo-pela-NT',
    '1.2027-01-04.nfe.simples.cAtivSN', '1.2027-01-04.nfe.simples.cAtivSN.gTribSN', '1.2027-01-04.nfe.simples.completo-pela-NT',
    '1.2027-04-27.nfce.simples.cAtivSN', '1.2027-04-27.nfce.simples.cAtivSN.gTribSN', '1.2027-04-27.nfce.simples.completo-pela-NT',
    '1.2027-04-27.nfe.simples.cAtivSN', '1.2027-04-27.nfe.simples.cAtivSN.gTribSN', '1.2027-04-27.nfe.simples.completo-pela-NT',
  ],
  "REGRA_LEIAUTE[COFINS(748), PIS(745), pag/vTroco(866)]": [
    '2.2027-01-04.nfe.E1.certo.sem-PIS-COFINS', '2.2027-01-04.nfe.E2.certo.sem-PIS-COFINS', '2.2027-01-04.nfe.E3.certo.sem-PIS-COFINS',
    '2.2027-01-04.nfe.E4.certo.sem-PIS-COFINS', '2.2027-04-27.nfe.E1.certo.sem-PIS-COFINS', '2.2027-04-27.nfe.E2.certo.sem-PIS-COFINS',
    '2.2027-04-27.nfe.E3.certo.sem-PIS-COFINS', '2.2027-04-27.nfe.E4.certo.sem-PIS-COFINS', '3.2027-01-04.PR.certo', '3.2027-01-04.PR104.certo',
    '3.2027-01-04.SP.certo', '3.2027-04-27.PR.certo', '3.2027-04-27.PR104.certo', '3.2027-04-27.SP.certo',
  ],
  "REGRA_LEIAUTE[COFINS(748), PIS(745)]": [
    '1.2026-12-31.nfe.mei.sem-PIS-COFINS', '1.2026-12-31.nfe.simples.sem-PIS-COFINS', '1.2027-01-04.nfe.mei.sem-PIS-COFINS',
    '1.2027-01-04.nfe.simples.sem-PIS-COFINS', '1.2027-04-27.nfe.mei.sem-PIS-COFINS', '1.2027-04-27.nfe.simples.sem-PIS-COFINS',
    '2.2026-12-31.nfe.A26.sem-PIS-COFINS', '2.2027-01-04.nfe.E1.sem-vItem.sem-PIS-COFINS',
    '6.2027-01-04.devolucao.de-2026.real.sem-IBSCBS.sem-PIS-COFINS', '6.2027-01-04.devolucao.de-2027.real.espelho-1-de-3.sem-PIS-COFINS',
    '6.2027-01-04.devolucao.de-2027.real.espelho-2-de-3.sem-PIS-COFINS', '6.2027-04-27.devolucao.de-2026.real.sem-IBSCBS.sem-PIS-COFINS',
    '6.2027-04-27.devolucao.de-2027.real.espelho-1-de-3.sem-PIS-COFINS', '6.2027-04-27.devolucao.de-2027.real.espelho-2-de-3.sem-PIS-COFINS',
  ],
  "REGRA_LEIAUTE[pag/vTroco(866)]": [
    '2.2027-01-04.nfce.E2.certo.com-PIS-COFINS-08', '2.2027-01-04.nfce.E2.certo.sem-PIS-COFINS', '2.2027-01-04.nfce.cupom.sem-troco',
    '2.2027-01-04.nfe.E1.certo.com-PIS-COFINS-08', '2.2027-01-04.nfe.E2.certo.com-PIS-COFINS-08', '2.2027-01-04.nfe.E3.certo.com-PIS-COFINS-08',
    '2.2027-01-04.nfe.E4.certo.com-PIS-COFINS-08', '2.2027-04-27.nfce.E2.certo.com-PIS-COFINS-08', '2.2027-04-27.nfce.E2.certo.sem-PIS-COFINS',
    '2.2027-04-27.nfce.cupom.sem-troco', '2.2027-04-27.nfe.E1.certo.com-PIS-COFINS-08', '2.2027-04-27.nfe.E2.certo.com-PIS-COFINS-08',
    '2.2027-04-27.nfe.E3.certo.com-PIS-COFINS-08', '2.2027-04-27.nfe.E4.certo.com-PIS-COFINS-08',
  ],
  "TOTAL_DIVERGENTE[vFCPUFDest, vICMSUFDest, vICMSUFRemet]": [
    '0.2026-12-31.nfce.mei.sem-IBSCBS.com-a-ponte', '0.2026-12-31.nfce.simples.sem-IBSCBS.com-a-ponte', '0.2026-12-31.nfe.mei.sem-IBSCBS.com-a-ponte',
    '0.2026-12-31.nfe.simples.sem-IBSCBS.com-a-ponte', '0.2027-01-04.nfce.mei.sem-IBSCBS.com-a-ponte',
    '0.2027-01-04.nfce.simples.sem-IBSCBS.com-a-ponte', '0.2027-01-04.nfe.mei.sem-IBSCBS.com-a-ponte',
    '0.2027-01-04.nfe.simples.sem-IBSCBS.com-a-ponte', '0.2027-04-27.nfce.mei.sem-IBSCBS.com-a-ponte',
    '0.2027-04-27.nfce.simples.sem-IBSCBS.com-a-ponte', '0.2027-04-27.nfe.mei.sem-IBSCBS.com-a-ponte',
    '0.2027-04-27.nfe.simples.sem-IBSCBS.com-a-ponte',
  ],
  "REGRA_LEIAUTE[total/vNFTot(1004), vItem(1137)]": [
    '1.2027-04-27.nfce.simples.gIBSCBS-cheio-sem-opcao', '1.2027-04-27.nfe.simples.gIBSCBS-cheio-sem-opcao',
    '2.2027-04-27.nfe.E1.sem-vItem.com-PIS-COFINS-08', '2.2027-04-27.nfe.E1.vNF-com-tributo', '2.2027-04-27.nfe.E2.CBS-aliquota-9',
    '2.2027-04-27.nfe.E4.vCBS-393-na-tolerancia.sem-vItem', '2.2027-04-27.nfe.E4.vCBS-394-fora-da-tolerancia', '3.2027-04-27.PR.so-o-ICMS.sem-vItem',
    '3.2027-04-27.PR104.so-o-ICMS.sem-vItem', '3.2027-04-27.SP.so-o-ICMS.sem-vItem', '6.2027-04-27.devolucao.de-2027.real.espelho-2-de-3.sem-vItem',
  ],
  "TOTAL_DIVERGENTE[vItem(1105)]": [
    '2.2026-12-31.nfe.A26.vItem-com-tributo', '2.2027-01-04.nfce.E1.pagamento-menor', '2.2027-01-04.nfce.cupom.troco-sobre-vNF',
    '2.2027-01-04.nfe.E1.certo.sem-pagamento.com-PIS-COFINS-08', '2.2027-04-27.nfce.E1.pagamento-menor', '2.2027-04-27.nfce.cupom.troco-sobre-vNF',
    '2.2027-04-27.nfe.E1.certo.sem-pagamento.com-PIS-COFINS-08', '6.2027-01-04.devolucao.de-2027.real.espelho-1-de-3.com-PIS-COFINS-08',
    '6.2027-01-04.devolucao.de-2027.real.espelho-2-de-3.com-PIS-COFINS-08', '6.2027-04-27.devolucao.de-2027.real.espelho-1-de-3.com-PIS-COFINS-08',
    '6.2027-04-27.devolucao.de-2027.real.espelho-2-de-3.com-PIS-COFINS-08',
  ],
  "REGRA_LEIAUTE[total/vNFTot(1004)]": [
    '0.2027-04-27.nfce.simples.so-CST.com-a-ponte', '0.2027-04-27.nfce.simples.so-CST.com-a-ponte-e-sem-totais-zerados',
    '0.2027-04-27.nfe.simples.so-CST.com-a-ponte', '0.2027-04-27.nfe.simples.so-CST.com-a-ponte-e-sem-totais-zerados',
    '1.2027-04-27.nfce.simples.gTribSN', '1.2027-04-27.nfce.simples.so-CST', '1.2027-04-27.nfce.simples.so-CST.total-zerado-do-DZ23',
    '1.2027-04-27.nfe.simples.gTribSN', '1.2027-04-27.nfe.simples.so-CST', '1.2027-04-27.nfe.simples.so-CST.total-zerado-do-DZ23',
  ],
  "http_422[extra_forbidden:emitente.tpRegimeIBSCBS, extra_forbidden:itens.0.cAtivSN]": [
    '1.2026-12-31.nfce.simples.por-fora.tpRegimeIBSCBS-1', '1.2026-12-31.nfe.simples.por-fora.tpRegimeIBSCBS-1',
    '1.2027-01-04.nfce.simples.por-fora.tpRegimeIBSCBS-1', '1.2027-01-04.nfe.simples.por-fora.tpRegimeIBSCBS-1',
    '1.2027-04-27.nfce.simples.por-fora.tpRegimeIBSCBS-1', '1.2027-04-27.nfe.simples.por-fora.tpRegimeIBSCBS-1',
  ],
  "TOTAL_DIVERGENTE[IBSCBSTot/gCBS/vCBS, IBSCBSTot/gCBS/vDevTrib, IBSCBSTot/gCBS/vDif, IBSCBSTot/gIBS/gIBSMun/vDevTrib, IBSCBSTot/gIBS/gIBSMun/vDif, IBSCBSTot/gIBS/gIBSMun/vIBSMun, IBSCBSTot/gIBS/gIBSUF/vDevTrib, IBSCBSTot/gIBS/gIBSUF/vDif, IBSCBSTot/gIBS/gIBSUF/vIBSUF, IBSCBSTot/gIBS/vIBS, vFCPUFDest, vICMSUFDest, vICMSUFRemet]": [
    '0.2026-12-31.nfce.simples.so-CST.com-a-ponte', '0.2026-12-31.nfe.simples.so-CST.com-a-ponte', '0.2027-01-04.nfce.simples.so-CST.com-a-ponte',
    '0.2027-01-04.nfe.simples.so-CST.com-a-ponte',
  ],
  "TOTAL_DIVERGENTE[IBSCBSTot/gCBS/vCBS, IBSCBSTot/gCBS/vDevTrib, IBSCBSTot/gCBS/vDif, IBSCBSTot/gIBS/gIBSMun/vDevTrib, IBSCBSTot/gIBS/gIBSMun/vDif, IBSCBSTot/gIBS/gIBSMun/vIBSMun, IBSCBSTot/gIBS/gIBSUF/vDevTrib, IBSCBSTot/gIBS/gIBSUF/vDif, IBSCBSTot/gIBS/gIBSUF/vIBSUF, IBSCBSTot/gIBS/vIBS]": [
    '1.2026-12-31.nfce.simples.so-CST.total-zerado-do-DZ23', '1.2026-12-31.nfe.simples.so-CST.total-zerado-do-DZ23',
    '1.2027-01-04.nfce.simples.so-CST.total-zerado-do-DZ23', '1.2027-01-04.nfe.simples.so-CST.total-zerado-do-DZ23',
  ],
  "EVENTO_FORA_DO_PRAZO": [
    '6.2027-01-04.cancelar-NFe-de-2026.fora-do-prazo', '6.2027-04-27.cancelar-NFe-de-2026.fora-do-prazo',
  ],
  "PEDIDO_INVALIDO": [
    '0.2026-12-31.cancelamento.como-sai-do-DZ23', '0.2026-12-31.carta-de-correcao.como-sai-do-DZ23',
  ],
  "REGRA_LEIAUTE[emit.condicao(812)]": [
    '5.2026-12-31.dce.mei-para-consumidor', '5.2027-01-04.dce.mei-para-consumidor',
  ],
  "REGRA_LEIAUTE[pag/vTroco(869)]": [
    '2.2027-01-04.nfce.cupom.troco-certo', '2.2027-04-27.nfce.cupom.troco-certo',
  ],
  "TOTAL_DIVERGENTE[vItem(1105), vNFTot]": [
    '2.2027-01-04.nfe.E1.vNFTot-errado', '2.2027-04-27.nfe.E1.vNFTot-errado',
  ],
  "REGRA_LEIAUTE[COFINS(748), PIS(745), total/vNFTot(1004), vItem(1137)]": [
    '2.2027-04-27.nfe.E1.sem-vItem.sem-PIS-COFINS',
  ],
  "REGRA_LEIAUTE[COFINS(748), total/vNFTot(1004), vItem(1137)]": [
    '2.2027-04-27.nfe.E1.so-PIS-sem-COFINS',
  ],
  "REGRA_LEIAUTE[COFINS(748)]": [
    '2.2027-01-04.nfe.E1.so-PIS-sem-COFINS',
  ],
  "TOTAL_DIVERGENTE[vNF]": [
    '2.2027-01-04.nfe.E1.vNF-com-tributo',
  ],
  "estado 0 modelos com motor": [
    '0.2026-12-31.capacidades.como-sai-do-DZ23',
  ],
  "estado degradado: O open_notas_br respondeu outra versão de contrato (esperado: 2).": [
    '0.2026-12-31.saude.como-sai-do-DZ23',
  ],
  "formato recusado (15 campos)": [
    '0.2026-12-31.dce.como-sai-do-DZ23',
  ],
  "formato recusado (22 campos)": [
    '0.2026-12-31.mdfe.como-sai-do-DZ23',
  ],
  "http_422[extra_forbidden:dhEmi, extra_forbidden:documento, extra_forbidden:emitente, missing:descricao, missing:valor]": [
    '0.2026-12-31.nfse_nacional.como-sai-do-DZ23',
  ],
};
const ESPERADO = new Map(Object.entries(LINHA_DE_BASE).flatMap(([resultado, ids]) => ids.map((id) => [id, resultado] as const)));

/** Diferenças entre uma rodada e a linha de base, em texto. */
function mudancas(casos: ReadonlyArray<{ id: string; resultado: string }>): string[] {
  const visto = new Map(casos.map((c) => [c.id, c.resultado]));
  return [
    ...[...ESPERADO].filter(([id, r]) => visto.get(id) !== r).map(([id, r]) => `${id}: era "${r}", agora "${visto.get(id) ?? 'não rodou'}"`),
    ...[...visto.keys()].filter((id) => !ESPERADO.has(id)).map((id) => `${id}: caso novo, "${visto.get(id)}"`),
  ];
}

describe('R27-A4: exemplos conferidos por fora do emissor', () => {
  it.each(Object.entries(prova.EXEMPLOS))('%s fecha: base sem ICMS, tributo a no máximo 1 centavo e vItem pela NT', (nome, e) => {
    const semTributoNovo = e.vProd - (e.vDesc ?? 0) + (e.vFrete ?? 0);
    const icms = ((e.bcICMS ?? semTributoNovo) * (e.pICMS ?? 180_000)) / 1_000_000;
    expect(Math.abs(e.vICMS - icms)).toBeLessThanOrEqual(1);
    // Devolução em partes reparte cada campo pelo acumulado: a base pode ficar a até 2 centavos de "produto − ICMS" (regra UB16-10, removida; em produção a remoção vale em 22/03/2027).
    expect(Math.abs(e.vBC - (semTributoNovo - e.vICMS))).toBeLessThanOrEqual(nome.startsWith('D') ? 2 : 0);
    for (const [valor, ppm] of [[e.cbs, e.ppmCbs ?? 104_000], [e.uf, e.ppmUf ?? 500], [e.mun, e.ppmMun ?? 500]] as const) {
      expect(Math.abs(valor - (e.vBC * ppm) / 1_000_000)).toBeLessThanOrEqual(1);
    }
    expect(e.vItem).toBe(nome === 'A26' ? semTributoNovo : semTributoNovo + e.cbs + e.uf + e.mun); // em 2026 é só informativo
    if (e.bcICMS) expect(e.bcICMS).toBe(e.vItem); // CBS e IBS na base do ICMS: a base é o total da nota
  });

  it('o exemplo do Paraná é o do boletim 028/2026: base de 123,64 e ICMS de 14,84', () => {
    expect(prova.EXEMPLOS.PR).toMatchObject({ bcICMS: 12_364, vICMS: 1_484, cbs: 870, vBC: 10_000 });
    expect(Math.round(10_880 / 0.88)).toBe(12_364);
  });

  it('as três partes da devolução somam a nota original', () => {
    const { D1, D2, E2 } = prova.EXEMPLOS as Record<'D1' | 'D2' | 'E2', Exemplo>;
    for (const campo of ['vProd', 'vICMS', 'vBC', 'cbs', 'uf', 'mun', 'vItem'] as const) expect(D1[campo] * 2 + D2[campo]).toBe(E2[campo]);
  });
});

describe('R27-A4: travas do script', () => {
  const emissor = path.join(os.tmpdir(), 'emissor-SINTETICO');

  it('recusa pasta de trabalho dentro, ou em volta, dos dois repositórios', () => {
    expect(() => prova.conferirPasta(path.join(emissor, 'x'), emissor)).toThrow(/repositório do emissor/u);
    expect(() => prova.conferirPasta(path.dirname(emissor), emissor)).toThrow(/repositório do emissor/u);
    expect(() => prova.conferirPasta(path.join(RAIZ, 'backend', 'x'), emissor)).toThrow(/repositório do DZ23/u);
    expect(prova.conferirPasta(path.join(os.tmpdir(), 'r27-a4-pasta-que-nao-existe'), emissor)).toContain('r27-a4-pasta-que-nao-existe');
  });

  it('recusa pasta que já tem coisa de outra pessoa', () => {
    expect(() => prova.conferirPasta(path.dirname(process.execPath), emissor)).toThrow(/não é desta prova/u);
  });

  it('só fala com esta máquina, e só em http', () => {
    expect(prova.conferirEndereco('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    for (const url of ['https://nfe.fazenda.gov.br/', 'http://10.0.0.5:80', 'http://127.0.0.1.exemplo.invalid/', 'https://127.0.0.1/']) expect(() => prova.conferirEndereco(url)).toThrow(/fora desta máquina/u);
  });

  it('exige os caminhos e recusa opção desconhecida', () => {
    expect(() => prova.lerArgumentos([])).toThrow(/--emissor/u);
    expect(() => prova.lerArgumentos(['--producao', 'sim'])).toThrow(/Opção desconhecida/u);
    expect(() => prova.lerArgumentos(['--emissor', emissor, '--pasta', path.join(os.tmpdir(), 'x-a4'), '--saida', 'y', '--commit', '--upload-pack=x'])).toThrow(/Commit inválido/u);
  });
});

describe('R27-A4: leitura do resultado', () => {
  it('resume a recusa com o campo e a rejeição, sempre na mesma ordem', () => {
    const corpo = { codigo: 'REGRA_LEIAUTE', detalhes: [{ tag: 'PIS', regra: 'MOC 7.0, Anexo I, Q01 (745): NF-e sem grupo do PIS' }, { tag: 'COFINS', regra: 'MOC 7.0, Anexo I, S01 (748): x' }] };
    expect(prova.resumir(422, corpo)).toBe('REGRA_LEIAUTE[COFINS(748), PIS(745)]');
    expect(prova.resumir(201, { estado: 'autorizado' })).toBe('aceito');
    expect(prova.resumir(201, { estado: 'situacao_incerta' })).toBe('estado situacao_incerta');
  });

  it('recusa certa pelo motivo errado não conta como certa', () => {
    expect(prova.julgar('recusar:869', 'REGRA_LEIAUTE[pag/vTroco(869)]')).toBe('certo');
    expect(prova.julgar('recusar:869', 'TOTAL_DIVERGENTE[vItem(1105)]')).toBe('recusa, mas por OUTRO motivo');
    expect(prova.julgar('recusar:1137+1004', 'REGRA_LEIAUTE[COFINS(748), total/vNFTot(1004), vItem(1137)]')).toBe('recusa certa, com outro motivo junto');
    expect(prova.julgar('recusar:1105', 'aceito')).toBe('ERRADO: aceita nota errada');
    expect(prova.julgar('aceitar', 'REGRA_LEIAUTE[PIS(745)]')).toBe('ERRADO: recusa nota certa');
    expect(prova.julgar('nao-medivel', 'aceito')).toMatch(/NÃO foi provado/u);
  });
});

describe('R27-A4: o corpo que o DZ23 monta hoje', () => {
  const documento = dz23Documento({ simples: true, destinatario: 'pf', itens: [{ quantidade: '1', unitario: 100_000, pis: false }] });
  const corpo = toOpenNotasV2(translateDz23ToOpenNotasV2(documento, 'nfe') as unknown as Record<string, unknown>, 'nfe', { reference: 'A'.repeat(32), replaces: null, environment: 'simulacao' });

  it('usa um formato diferente do emissor (`documento.det` em vez de `itens`): quando a B2 acertar, este teste muda', () => {
    expect(corpo).toHaveProperty('documento.det');
    expect(corpo).not.toHaveProperty('itens');
    expect(corpo.emitente).toHaveProperty('CNPJ');
    expect(corpo.documento).toMatchObject({ total: { ICMSTot: { vFCPUFDest_cents: 0, vICMSUFDest_cents: 0, vICMSUFRemet_cents: 0 } } });
  });

  it('a ponte da prova troca só os nomes: nenhum valor muda', () => {
    const traduzido = prova.traduzirParaOEmissor(corpo, { limpar: true });
    const original = corpo.documento as { det: Array<{ prod: Record<string, unknown> }>; total: { ICMSTot: Record<string, unknown> } };
    for (const campo of ['vProd_cents', 'vUnCom_cents', 'qCom_dec', 'CFOP', 'NCM']) expect(traduzido.itens[0]![campo]).toBe(original.det[0]!.prod[campo]);
    for (const [campo, valor] of Object.entries(traduzido.total)) expect(valor).toBe(original.total.ICMSTot[campo]);
    expect(traduzido.itens[0]).toMatchObject({ ICMS: { orig: '0', CSOSN: '102' }, PIS: { CST: '49', vPIS_cents: 0 }, COFINS: { CST: '49', vCOFINS_cents: 0 } });
    expect(traduzido.total).not.toHaveProperty('vICMSUFDest_cents');
  });
});

describe('R27-A4: linha de base do emissor', () => {
  it('cobre todos os casos fixos, sem repetir id', () => {
    const fixos = Object.values(prova.casosFixos()).flat().map((c) => c.id);
    expect(new Set(fixos).size).toBe(fixos.length);
    expect(fixos.filter((id) => !ESPERADO.has(id))).toEqual([]);
    expect(Object.values(LINHA_DE_BASE).flat()).toHaveLength(ESPERADO.size);
  });

  it.each(['nfe', 'nfce'])('%s: o que decide a primeira liberação (Simples e MEI)', (modelo) => {
    const de = (data: string, resto: string) => ESPERADO.get(`1.${data}.${modelo}.${resto}`);
    for (const data of ['2026-12-31', '2027-01-04', '2027-04-27']) {
      expect(de(data, 'simples.sem-IBSCBS')).toBe('aceito');
      expect(de(data, 'mei.sem-IBSCBS')).toBe('aceito');
      expect(de(data, 'simples.so-CST.vItem-e-vNFTot')).toBe('aceito');
      expect(de(data, 'simples.completo-pela-NT')).toContain('cAtivSN');
    }
    expect(de('2027-01-04', 'simples.so-CST')).toBe('aceito');
    expect(de('2027-04-27', 'simples.so-CST')).toContain('1004');
  });

  it('a comparação acusa caso que mudou, que sumiu e que apareceu', () => {
    const igual = [...ESPERADO].map(([id, resultado]) => ({ id, resultado }));
    expect(mudancas(igual)).toEqual([]);
    expect(mudancas([{ ...igual[0]!, resultado: 'outro' }, ...igual.slice(2), { id: 'novo', resultado: 'aceito' }])).toHaveLength(3);
  });

  const arquivo = process.env.R27_EMISSOR_RESULTADO;
  it.skipIf(!arquivo)('rodada nova (R27_EMISSOR_RESULTADO) igual à linha de base', () => {
    expect(existsSync(arquivo!)).toBe(true);
    const rodada = JSON.parse(readFileSync(arquivo!, 'utf8')) as {
      commit: string; openapi_sha256: string; casos: Array<{ id: string; resultado: string; xsd?: Record<string, string> }>;
      rede: { trava: Record<string, string>; tentativas_do_emissor_durante_os_casos: unknown[] };
    };
    expect(Object.values(rodada.rede.trava).every((v) => v === 'bloqueado')).toBe(true);
    expect(rodada.rede.tentativas_do_emissor_durante_os_casos).toEqual([]);
    expect(rodada.casos.filter((c) => Object.values(c.xsd ?? {}).some((v) => v !== 'passa')).map((c) => c.id)).toEqual([]);
    expect(mudancas(rodada.casos)).toEqual([]);
    if (rodada.commit === COMMIT_DA_LINHA_DE_BASE) expect(rodada.openapi_sha256).toBe(OPENAPI_DA_LINHA_DE_BASE);
  });
});
