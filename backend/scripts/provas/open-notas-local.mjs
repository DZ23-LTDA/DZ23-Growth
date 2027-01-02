#!/usr/bin/env node
/**
 * R27-A4 (REQ-R27-012): prova com o emissor open_notas_br DE VERDADE, numa cópia isolada, na própria máquina.
 *
 * O que faz, do zero e sem deixar resto:
 *   1. lê um commit do repositório do emissor com `git archive` (só leitura) e extrai para uma pasta à parte;
 *   2. cria um Python só dessa pasta e instala as dependências que o próprio emissor declara (é o único passo com internet);
 *   3. sobe PostgreSQL e Redis descartáveis e o emissor em 127.0.0.1, com certificado SINTETICO gerado na hora;
 *   4. impede a saída de rede do emissor (trava no processo, conferida por teste antes de qualquer caso);
 *   5. roda os casos em quatro relógios (31/12/2026, 01/01/2027, 04/01/2027 e 27/04/2027) e guarda pedido e resposta;
 *   6. valida cada XML no esquema do emissor e no esquema oficial vigente (`--xsd-oficial`);
 *   7. repete a conferência com as regras de PRODUÇÃO, sem transmitir;
 *   8. encerra tudo e apaga a pasta.
 *
 * Nada é transmitido: a autoridade é o simulador em processo do próprio emissor. "Aceito" aqui NÃO é autorização da SEFAZ.
 * Uso e leitura do resultado: README-open-notas-local.md.
 */
/* global Blob, console, fetch, FormData, process, setTimeout, URL */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RAIZ_DZ23 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MARCA = '.r27-a4-emissor-local';
export const CNPJ_SINTETICO = '11222333000181';

// ------------------------------------------------------------------------------------------------ relógios e exemplos

export const DATAS = Object.freeze({
  d2026: { id: '2026-12-31', relogio: '2026-12-31T20:00:00-03:00', dhEmi: '2026-12-31T19:58:00-03:00' },
  virada: { id: '2027-01-01', relogio: '2027-01-01T10:00:00-03:00', dhEmi: '2027-01-01T09:58:00-03:00' },
  jan: { id: '2027-01-04', relogio: '2027-01-04T10:00:00-03:00', dhEmi: '2027-01-04T09:58:00-03:00' },
  abr: { id: '2027-04-27', relogio: '2027-04-27T10:00:00-03:00', dhEmi: '2027-04-27T09:58:00-03:00' },
});

/**
 * Exemplos em centavos (planos/R27-pedidos-open-notas-br.md e boletim 028/2026 do Paraná). ICMS de 18 % é SINTETICO.
 * `vItem` = vProd − vDesc + vFrete + CBS + IBS. O teste confere cada conta sem usar o emissor.
 */
export const EXEMPLOS = Object.freeze({
  E1: { vProd: 100000, vICMS: 18000, vBC: 82000, cbs: 8528, uf: 41, mun: 41, vItem: 108610 },
  E2: { vProd: 92072, vICMS: 16573, vBC: 75499, cbs: 7852, uf: 38, mun: 38, vItem: 100000 },
  E3: { vProd: 92074, vDesc: 13351, vFrete: 2762, vICMS: 14667, vBC: 66818, cbs: 6949, uf: 33, mun: 33, vItem: 88500 },
  E4: { vProd: 4603, vICMS: 829, vBC: 3774, cbs: 393, uf: 2, mun: 2, vItem: 5000 },
  // CBS e IBS dentro da base do ICMS. PR = exemplo oficial (CBS ilustrativa de 8,7 %); PR104 = a mesma conta com 10,4 %.
  PR: { vProd: 11484, bcICMS: 12364, pICMS: 120000, vICMS: 1484, vBC: 10000, cbs: 870, ppmCbs: 87000, uf: 5, mun: 5, vItem: 12364 },
  PR104: { vProd: 11507, bcICMS: 12557, pICMS: 120000, vICMS: 1507, vBC: 10000, cbs: 1040, uf: 5, mun: 5, vItem: 12557 },
  SP: { vProd: 100000, bcICMS: 108450, vICMS: 19521, vBC: 80479, cbs: 8370, uf: 40, mun: 40, vItem: 108450 },
  // NFC-e do pedido 02-e: dois itens, dinheiro 150,00 + 150,00.
  C1: { vProd: 8283, vICMS: 1491, vBC: 6792, cbs: 706, uf: 3, mun: 3, vItem: 8995 },
  C2: { vProd: 18404, vICMS: 3313, vBC: 15091, cbs: 1570, uf: 8, mun: 8, vItem: 19990 },
  // Devolução do E2 em três partes.
  D1: { vProd: 30691, vICMS: 5524, vBC: 25166, cbs: 2617, uf: 13, mun: 13, vItem: 33334 },
  D2: { vProd: 30690, vICMS: 5525, vBC: 25167, cbs: 2618, uf: 12, mun: 12, vItem: 33332 },
  // Fato de 2026: CBS 0,9 % e IBS 0,1 % só informativos (não somam ao vItem).
  A26: { vProd: 100000, vICMS: 18000, vBC: 82000, cbs: 738, ppmCbs: 9000, uf: 82, ppmUf: 1000, mun: 0, ppmMun: 0, vItem: 100000 },
});

// ------------------------------------------------------------------------------------------------ pedido no vocabulário do emissor

const ENDERECO = {
  SP: { logradouro: 'Rua SINTETICA', numero: '1', bairro: 'Centro', municipio: 'Sao Paulo', codigo_municipio: '3550308', uf: 'SP', cep: '01001000' },
  PR: { logradouro: 'Rua SINTETICA', numero: '1', bairro: 'Centro', municipio: 'Curitiba', codigo_municipio: '4106902', uf: 'PR', cep: '80010000' },
};
const referencia = () => randomBytes(16).toString('hex');
const calculo = () => ({ id: randomUUID(), motor: 'fiscal-engine:v1', arredondamento: 'nbr5891-half-even-v1' });
const semCampos = (objeto, campos) => Object.fromEntries(Object.entries(objeto).filter(([campo]) => !campos.includes(campo)));
const soma = (lista, ler) => lista.reduce((total, item) => total + (ler(item) ?? 0), 0);

const PIS_COFINS = {
  zero: { PIS: { CST: '49', vBC_cents: 0, pPIS_ppm: 0, vPIS_cents: 0 }, COFINS: { CST: '49', vBC_cents: 0, pCOFINS_ppm: 0, vCOFINS_cents: 0 } },
  nt: { PIS: { CST: '08' }, COFINS: { CST: '08' } },
  so_pis: { PIS: { CST: '08' } },
  sem: {},
};

function grupoIbsCbs(ex) {
  return {
    vBC_cents: ex.vBC,
    gIBSUF: { pIBSUF_ppm: ex.ppmUf ?? 500, vIBSUF_cents: ex.uf },
    gIBSMun: { pIBSMun_ppm: ex.ppmMun ?? 500, vIBSMun_cents: ex.mun },
    vIBS_cents: ex.uf + ex.mun,
    gCBS: { pCBS_ppm: ex.ppmCbs ?? 104000, vCBS_cents: ex.cbs },
  };
}

/** Item de regime regular a partir de um exemplo. `extra` troca ou acrescenta campo. */
function itemRegular(ex, { pis = 'sem', comVItem = true, vItem, ibscbs = true, cfop = '5102', extra = {} } = {}) {
  return {
    cProd: 'SKU-1', xProd: 'Produto SINTETICO', NCM: '94036000', CFOP: cfop, uCom: 'UN', indTot: '1', qCom_dec: '1.0000', vUnCom_cents: ex.vProd, vProd_cents: ex.vProd,
    ...(ex.vDesc ? { vDesc_cents: ex.vDesc } : {}), ...(ex.vFrete ? { vFrete_cents: ex.vFrete } : {}),
    ICMS: { orig: '0', CST: '00', modBC: '3', vBC_cents: ex.bcICMS ?? ex.vProd - (ex.vDesc ?? 0) + (ex.vFrete ?? 0), pICMS_ppm: ex.pICMS ?? 180000, vICMS_cents: ex.vICMS },
    ...PIS_COFINS[pis],
    ...(ibscbs ? { IBSCBS: { CST: '000', cClassTrib: '000001', gIBSCBS: grupoIbsCbs(ex) } } : {}),
    ...(comVItem ? { vItem_cents: vItem ?? ex.vItem } : {}),
    ...extra,
  };
}

/** Item do Simples ou do MEI, 1.000,00. `ibscbs`: null = sem o grupo; 'cst' = só CST e cClassTrib. */
function itemSimples({ pis = 'zero', ibscbs = null, gTribSN = false, cAtivSN = null, comVItem = false, csosn = '102', cfop = '5102', cheio = false } = {}) {
  return {
    cProd: 'SKU-1', xProd: 'Produto SINTETICO', NCM: '94036000', CFOP: cfop, uCom: 'UN', indTot: '1', qCom_dec: '1.0000', vUnCom_cents: 100000, vProd_cents: 100000,
    ICMS: { orig: '0', CSOSN: csosn }, ...PIS_COFINS[pis],
    ...(ibscbs || gTribSN || cheio ? {
      IBSCBS: {
        CST: '000', cClassTrib: '000001',
        ...(cheio ? { gIBSCBS: grupoIbsCbs({ vBC: 100000, cbs: 10400, uf: 50, mun: 50 }) } : {}),
        // Alíquotas efetivas do Simples: SINTETICAS. O DZ23 ainda não calcula esse valor.
        ...(gTribSN ? { gTribSN: { gIBSSN: { pIBSSN_ppm: 100, vIBSSN_cents: 10 }, gCBSSN: { pCBSSN_ppm: 9000, vCBSSN_cents: 900 } } } : {}),
      },
    } : {}),
    ...(cAtivSN ? { cAtivSN } : {}),
    ...(comVItem ? { vItem_cents: cheio ? 110500 : 100000 } : {}),
  };
}

function totais(itens) {
  const g = (i) => i.IBSCBS?.gIBSCBS;
  const comIbs = itens.some((i) => i.IBSCBS);
  const vProd = soma(itens, (i) => i.vProd_cents);
  const vDesc = soma(itens, (i) => i.vDesc_cents);
  const vFrete = soma(itens, (i) => i.vFrete_cents);
  const comValores = itens.some(g);
  const sn = itens.some((i) => i.IBSCBS?.gTribSN);
  return {
    vBC_cents: soma(itens, (i) => i.ICMS.vBC_cents), vICMS_cents: soma(itens, (i) => i.ICMS.vICMS_cents), vProd_cents: vProd, vDesc_cents: vDesc,
    ...(vFrete ? { vFrete_cents: vFrete } : {}), vPIS_cents: 0, vCOFINS_cents: 0, vNF_cents: vProd - vDesc + vFrete,
    ...(comIbs ? {
      IBSCBSTot: {
        vBCIBSCBS_cents: soma(itens, (i) => g(i)?.vBC_cents),
        ...(comValores ? {
          gIBS: {
            gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: soma(itens, (i) => g(i)?.gIBSUF.vIBSUF_cents) },
            gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: soma(itens, (i) => g(i)?.gIBSMun.vIBSMun_cents) },
            vIBS_cents: soma(itens, (i) => g(i)?.vIBS_cents), vCredPres_cents: 0, vCredPresCondSus_cents: 0,
          },
          gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: soma(itens, (i) => g(i)?.gCBS.vCBS_cents), vCredPres_cents: 0, vCredPresCondSus_cents: 0 },
        } : {}),
        ...(sn ? { gTribSN: { vIBSSN_cents: soma(itens, (i) => i.IBSCBS?.gTribSN?.gIBSSN.vIBSSN_cents), vCBSSN_cents: soma(itens, (i) => i.IBSCBS?.gTribSN?.gCBSSN.vCBSSN_cents) } } : {}),
      },
    } : {}),
    ...(itens.some((i) => i.vItem_cents !== undefined) ? { vNFTot_cents: soma(itens, (i) => i.vItem_cents) } : {}),
  };
}

/** Pedido completo no vocabulário REAL do emissor. `total`, `pag` e `raiz` trocam partes depois de montado. */
function nota({ data, modelo = 'nfe', crt = '3', uf = 'SP', itens, total = {}, pagamento, emitente = {}, raiz = {} }) {
  const calculado = { ...totais(itens), ...total };
  const paga = pagamento ?? { detPag: [{ tPag: '01', vPag_cents: calculado.vNFTot_cents ?? calculado.vNF_cents }] };
  return {
    referencia: referencia(), ambiente: 'simulacao', calculo: calculo(), dhEmi: data.dhEmi, natOp: 'Venda SINTETICA', serie: 1, tpNF: '1', idDest: '1', finNFe: '1',
    indFinal: '1', indPres: '1',
    emitente: { cnpj: CNPJ_SINTETICO, nome: 'Empresa SINTETICA Ltda', ie: '110042490114', crt, ...ENDERECO[uf], ...emitente },
    ...(modelo === 'nfe' ? { destinatario: { documento: '52998224725', nome: 'Cliente SINTETICO', indIEDest: '9', ...ENDERECO[uf] } } : { nfce: {} }),
    itens, total: calculado, transp: { modFrete: '9' }, pag: paga, ...raiz,
  };
}

/**
 * PONTE usada só nesta prova: passa o corpo que o DZ23 monta hoje (`documento.det`, `emitente.CNPJ`) para o vocabulário do
 * emissor (`itens`, `emitente.cnpj`). Não muda número. Com `limpar`, tira os totais zerados que o emissor não soma.
 * O produto NÃO tem esta ponte: ver o achado 1 do README da A4.
 */
export function traduzirParaOEmissor(corpo, { limpar = false } = {}) {
  const { documento: d, emitente: e } = corpo;
  const endereco = (x = {}) => ({ logradouro: x.xLgr, numero: x.nro, bairro: x.xBairro, municipio: x.xMun ?? 'Municipio SINTETICO', codigo_municipio: x.cMun, uf: x.UF, cep: x.CEP });
  const dentro = (grupo) => (grupo ? Object.values(grupo)[0] : undefined);
  const semVazio = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  const ide = d.ide;
  const icmsTot = { ...d.total.ICMSTot };
  const ibsTot = d.total.IBSCBSTot ? JSON.parse(JSON.stringify(d.total.IBSCBSTot)) : undefined;
  if (limpar) {
    for (const campo of ['vFCPUFDest_cents', 'vICMSUFDest_cents', 'vICMSUFRemet_cents']) if (icmsTot[campo] === 0) delete icmsTot[campo];
    if (ibsTot && !d.det.some((i) => i.imposto.IBSCBS?.gIBSCBS)) { delete ibsTot.gIBS; delete ibsTot.gCBS; }
  }
  return semVazio({
    referencia: corpo.referencia, ambiente: corpo.ambiente, calculo: corpo.calculo, dhEmi: corpo.dhEmi, natOp: ide.natOp, tpNF: ide.tpNF, idDest: ide.idDest,
    finNFe: ide.finNFe, indFinal: ide.indFinal, indPres: ide.indPres, indIntermed: ide.indIntermed, NFref: ide.NFref,
    emitente: { cnpj: e.CNPJ, nome: e.xNome, ie: e.IE, crt: e.CRT, ...endereco(e.enderEmit) },
    destinatario: d.dest ? semVazio({ documento: d.dest.CNPJ ?? d.dest.CPF, nome: d.dest.xNome, indIEDest: d.dest.indIEDest, IE: d.dest.IE, email: d.dest.email, ...endereco(d.dest.enderDest) }) : undefined,
    itens: d.det.map(({ prod, imposto }) => semVazio({
      ...semCampos(prod, ['cEAN', 'cEANTrib', 'uTrib', 'qTrib_dec', 'vUnTrib_cents']),
      ICMS: dentro(imposto.ICMS), PIS: dentro(imposto.PIS), COFINS: dentro(imposto.COFINS), IBSCBS: imposto.IBSCBS,
    })),
    total: semVazio({ ...icmsTot, IBSCBSTot: ibsTot }), transp: d.transp, pag: d.pag, infCpl: d.infAdic?.infCpl, nfce: ide.mod === '65' ? {} : undefined,
  });
}

// ------------------------------------------------------------------------------------------------ casos

const N1 = 'NT 2025.002 v1.61';
const N3 = 'NT 2026.005 v1.01';

/**
 * `norma`: o que a fonte manda na data. `aceitar`; `recusar:<o que a recusa tem de citar>`; `orientacao` = a NT pede, mas não dá
 * rejeição; `nao-confirmado` = sem fonte aberta nesta tarefa; `nao-medivel` = o emissor local não tem como provar.
 */
function caso(id, grupo, modelo, corpo, norma, fonte, pedido = null) {
  return { id, grupo, modelo, corpo, norma, fonte, pedido };
}

function casosSimples(data) {
  const lista = [];
  const em2027 = data.id >= '2027';
  const exigeTotal = data.id >= '2027-04-26';
  for (const modelo of ['nfe', 'nfce']) {
    const p = `1.${data.id}.${modelo}`;
    const crt1 = (nome, opcoes, norma, fonte, pedido, extra = {}) => lista.push(caso(`${p}.simples.${nome}`, '1-simples-mei', modelo, nota({ data, modelo, crt: '1', itens: [itemSimples(opcoes)], ...extra }), norma, fonte, pedido));
    const mei = (nome, opcoes, norma, fonte, pedido, extra = {}) => lista.push(caso(`${p}.mei.${nome}`, '1-simples-mei', modelo, nota({ data, modelo, crt: '4', itens: [itemSimples(opcoes)], ...extra }), norma, fonte, pedido));
    const comTotal = exigeTotal ? 'recusar:1004' : 'aceitar';
    const semPis = modelo === 'nfe' && !em2027 ? 'recusar:745+748' : 'aceitar';
    crt1('sem-IBSCBS', {}, 'aceitar', `${N1}, UB12-10: falta do grupo é "implementação futura" em produção`, 'ONB-R27-06');
    crt1('so-CST', { ibscbs: 'cst' }, comTotal, `${N1}, UB13-30 exc. 2 e W60-05 (1004) desde 26/04/2027`, 'ONB-R27-06');
    crt1('so-CST.total-zerado-do-DZ23', { ibscbs: 'cst' }, comTotal, `${N1}, W34 a W59: zero é a soma dos itens`, 'ONB-R27-13', {
      total: { IBSCBSTot: { vBCIBSCBS_cents: 0, gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: 0 }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: 0 }, vIBS_cents: 0 }, gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: 0 } } },
    });
    crt1('so-CST.vItem-e-vNFTot', { ibscbs: 'cst', comVItem: true }, 'aceitar', `${N1}, VB01-10, W60-05 e W60-10`, 'ONB-R27-06');
    crt1('gTribSN', { ibscbs: 'cst', gTribSN: true }, comTotal, `${N3}, 2.3; W59h-10 a W59j-10`, 'ONB-R27-06');
    crt1('gTribSN.vItem-e-vNFTot', { ibscbs: 'cst', gTribSN: true, comVItem: true }, 'aceitar', `${N3}, 2.3`, 'ONB-R27-06');
    crt1('cAtivSN', { ibscbs: 'cst', cAtivSN: '01' }, comTotal, `${N3}, 2.2 (I17d)`, 'ONB-R27-05');
    crt1('cAtivSN.gTribSN', { ibscbs: 'cst', cAtivSN: '01', gTribSN: true }, comTotal, `${N3}, 2.2 e 2.3`, 'ONB-R27-05');
    crt1('completo-pela-NT', { ibscbs: 'cst', cAtivSN: '01', gTribSN: true, comVItem: true }, 'aceitar', `${N3}, 2.2 e 2.3; ${N1}, W60-05`, 'ONB-R27-05');
    crt1('sem-PIS-COFINS', { ibscbs: 'cst', pis: 'sem', comVItem: true }, semPis, `${N1}, Q01-20 e S01-20, exc. 2`, 'ONB-R27-03');
    crt1('gIBSCBS-cheio-sem-opcao', { cheio: true }, 'orientacao', `${N3}, 2.3: guia única não informa gIBSCBS (sem código de rejeição)`, 'ONB-R27-06');
    crt1('por-fora.tpRegimeIBSCBS-1', { cheio: true, cAtivSN: '01', comVItem: true }, 'aceitar', `${N3}, 2.1 (C21a)`, 'ONB-R27-04', { emitente: { tpRegimeIBSCBS: '1' } });
    mei('sem-IBSCBS', {}, 'aceitar', `${N3}, p. 7: MEI não informa o grupo`, 'ONB-R27-06');
    mei('sem-IBSCBS.vItem-e-vNFTot', { comVItem: true }, 'aceitar', `${N1}, W60-10`, 'ONB-R27-06');
    mei('sem-PIS-COFINS', { pis: 'sem' }, semPis, `${N1}, Q01-20 e S01-20, exc. 2`, 'ONB-R27-03');
    mei('com-IBSCBS', { ibscbs: 'cst', comVItem: true }, 'orientacao', `${N3}, p. 7: MEI não informa o grupo (sem código de rejeição)`, 'ONB-R27-06');
  }
  return lista;
}

const dinheiro = (centavos) => ({ detPag: [{ tPag: '01', vPag_cents: centavos }] });

function casosRegular(data) {
  const lista = [];
  const add = (nome, modelo, opcoes, norma, fonte, pedido) => lista.push(caso(`2.${data.id}.${modelo}.${nome}`, '2-real-presumido', modelo, nota({ data, modelo, ...opcoes }), norma, fonte, pedido));
  const so = (ex, opcoes) => [itemRegular(EXEMPLOS[ex], opcoes)];
  if (data.id < '2027') {
    add('A26.vItem-sem-tributo', 'nfe', { itens: so('A26', { pis: 'nt' }) }, 'aceitar', `${N1}, VB01-10: em 2026 não soma`, null);
    add('A26.vItem-com-tributo', 'nfe', { itens: so('A26', { pis: 'nt', vItem: 100820 }), pagamento: dinheiro(100000) }, 'recusar:1105', `${N1}, VB01-10 (1105)`, null);
    add('A26.sem-vItem', 'nfe', { itens: so('A26', { pis: 'nt', comVItem: false }) }, 'aceitar', `${N1}, VB01-05`, null);
    add('A26.sem-PIS-COFINS', 'nfe', { itens: so('A26', {}) }, 'recusar:745+748', `${N1}, Q01-20 (745) e S01-20 (748)`, null);
    lista.push(caso(`2.${data.id}.nfe.A26.dhEmi-em-UTC-ainda-31-12`, '2-real-presumido', 'nfe', { ...nota({ data, itens: so('A26', { pis: 'nt' }) }), dhEmi: '2027-01-01T02:30:00+00:00' }, 'aceitar', 'instante de 31/12 às 23h30 em Brasília', null));
    return lista;
  }
  const exige = data.id >= '2027-04-26';
  const semTotal = exige ? 'recusar:1137+1004' : 'aceitar';
  for (const modelo of ['nfe', 'nfce']) for (const ex of ['E1', 'E2', 'E3', 'E4']) {
    if (modelo === 'nfce' && ex !== 'E2') continue;
    add(`${ex}.certo.sem-PIS-COFINS`, modelo, { itens: so(ex) }, 'aceitar', `${N1}, VB01-10, W60-10, Q01-20 e S01-20 exc. 2`, 'ONB-R27-01, 02 e 03');
    add(`${ex}.certo.com-PIS-COFINS-08`, modelo, { itens: so(ex, { pis: 'nt' }) }, 'aceitar', `${N1}, VB01-10 e W60-10`, 'ONB-R27-01 e 02');
  }
  // Sem a conferência do pagamento no caminho aparece a do vItem: o emissor devolve um tipo de erro por vez.
  add('E1.certo.sem-pagamento.com-PIS-COFINS-08', 'nfe', { itens: so('E1', { pis: 'nt' }), pagamento: { detPag: [{ tPag: '90', vPag_cents: 0 }] } }, 'aceitar', `${N1}, VB01-10 e W60-10`, 'ONB-R27-01');
  add('E1.vItem-errado-sem-tributo', 'nfe', { itens: so('E1', { pis: 'nt', vItem: 100000 }) }, 'recusar:1105', `${N1}, VB01-10 (1105); NT 2026.008`, 'ONB-R27-01');
  add('E1.sem-vItem.sem-PIS-COFINS', 'nfe', { itens: so('E1', { comVItem: false }) }, semTotal, `${N1}, VB01-05 (1137), W60-05 (1004), Q01-20`, 'ONB-R27-03');
  add('E1.sem-vItem.com-PIS-COFINS-08', 'nfe', { itens: so('E1', { pis: 'nt', comVItem: false }) }, semTotal, `${N1}, VB01-05 (1137) e W60-05 (1004)`, null);
  add('E1.so-PIS-sem-COFINS', 'nfe', { itens: so('E1', { pis: 'so_pis', comVItem: false }) }, semTotal, `${N1}, S01-20 exc. 2`, 'ONB-R27-03');
  add('E1.vNF-com-tributo', 'nfe', { itens: so('E1', { pis: 'nt', comVItem: false }), total: { vNF_cents: 108610 }, pagamento: dinheiro(100000) }, 'recusar:vNF', `${N1}, W16-10 (610)`, null);
  add('E1.vNFTot-errado', 'nfe', { itens: so('E1', { pis: 'nt' }), total: { vNFTot_cents: 100000 }, pagamento: dinheiro(100000) }, 'recusar:vNFTot', `${N1}, W60-10 (1094)`, null);
  add('E4.vCBS-394-fora-da-tolerancia', 'nfe', { itens: [itemRegular({ ...EXEMPLOS.E4, cbs: 394, vItem: 5001 }, { pis: 'nt', comVItem: false })] }, 'recusar:1069', `${N1}, UB67-10 (1069)`, 'ONB-R27-07');
  add('E4.vCBS-393-na-tolerancia.sem-vItem', 'nfe', { itens: so('E4', { pis: 'nt', comVItem: false }) }, semTotal, `${N1}, UB67-10: tolerância de 0,01`, 'ONB-R27-07');
  add('E2.CBS-aliquota-9', 'nfe', { itens: [itemRegular({ ...EXEMPLOS.E2, ppmCbs: 90000, cbs: 6795, vItem: 98943 }, { pis: 'nt', comVItem: false })] }, 'recusar:1037', `${N1}, UB56-20 (1037): alíquota de 2027 é 10,4 %`, 'ONB-R27-14');
  const cupom = [itemRegular(EXEMPLOS.C1), { ...itemRegular(EXEMPLOS.C2), cProd: 'SKU-2' }];
  const duas = { detPag: [{ tPag: '01', vPag_cents: 15000 }, { tPag: '01', vPag_cents: 15000 }] };
  add('cupom.troco-certo', 'nfce', { itens: cupom, pagamento: { ...duas, vTroco_cents: 1015 } }, 'aceitar', `${N1}, YA09-10`, 'ONB-R27-01 e 02');
  add('cupom.sem-troco', 'nfce', { itens: cupom, pagamento: duas }, 'recusar:866', `${N1}, YA03-20 (866)`, null);
  add('cupom.troco-sobre-vNF', 'nfce', { itens: cupom, pagamento: { ...duas, vTroco_cents: 3313 } }, 'recusar:869', `${N1}, YA09-10 (869)`, null);
  add('E1.pagamento-menor', 'nfce', { itens: so('E1'), pagamento: dinheiro(100000) }, 'recusar:865', `${N1}, YA03-10 (865)`, null);
  // 3: CBS e IBS na base do ICMS.
  const fonte3 = { PR: 'Boletim 028/2026 (PR), exemplo oficial', PR104: 'mesma conta do boletim, CBS de 10,4 %', SP: 'RC 40123/2026 (SP); conta da K1' };
  for (const [ex, fonte] of Object.entries(fonte3)) {
    const uf = ex === 'SP' ? 'SP' : 'PR';
    // O exemplo do boletim usa CBS de 8,7 %, só ilustrativa: a UB56-20 manda recusar a alíquota numa nota de verdade.
    const norma = ex === 'PR' ? 'orientacao' : 'aceitar';
    const add3 = (nome, opcoes, n, pedido) => lista.push(caso(`3.${data.id}.${ex}.${nome}`, '3-icms-com-cbs-ibs', 'nfe', nota({ data, uf, itens: so(ex, opcoes) }), n, fonte, pedido));
    add3('certo', {}, norma, 'ONB-R27-01, 02 e 03');
    add3('so-o-ICMS.sem-vItem', { pis: 'nt', comVItem: false }, exige ? semTotal : norma, null);
  }
  return lista;
}

const devolucao = ({ data, crt, itens, chave, pis }) => nota({
  data, crt, itens, pagamento: { detPag: [{ tPag: '90', vPag_cents: 0 }] }, raiz: { finNFe: '4', tpNF: '0', natOp: 'Devolucao SINTETICA', NFref: [{ refNFe: chave }], ...(pis ?? {}) },
});

function casosDevolucao(data, chaves) {
  const lista = [];
  const add = (nome, corpo, norma, fonte, pedido) => lista.push(caso(`6.${data.id}.devolucao.${nome}`, '6-eventos-e-devolucao', 'nfe', corpo, norma, fonte, pedido));
  const exc = `${N1}, UB12-10 exc. 1 (nota anterior a 2027)`;
  const exige = data.id >= '2027-04-26';
  const real = (chave, item) => devolucao({ data, crt: '3', chave, itens: [item] });
  for (const [pis, rotulo, extra] of [['sem', 'sem-PIS-COFINS', ', 03'], ['nt', 'com-PIS-COFINS-08', '']]) {
    add(`de-2026.real.sem-IBSCBS.${rotulo}`, real(chaves.real, itemRegular(EXEMPLOS.A26, { pis, ibscbs: false, comVItem: false, cfop: '1202' })), 'aceitar', exc, pis === 'sem' ? 'ONB-R27-03 e 11' : 'ONB-R27-11');
    for (const [parte, ex] of [['1-de-3', 'D1'], ['2-de-3', 'D2']]) {
      add(`de-2027.real.espelho-${parte}.${rotulo}`, real(chaves.real2027, itemRegular(EXEMPLOS[ex], { pis, cfop: '1202' })), 'aceitar', `${N3}, 2.4; tolerância UB35-10, UB54-10 e UB67-10`, `ONB-R27-01${extra} e 11`);
    }
  }
  add('de-2027.real.espelho-2-de-3.sem-vItem', real(chaves.real2027, itemRegular(EXEMPLOS.D2, { pis: 'nt', cfop: '1202', comVItem: false })), exige ? 'recusar:1137+1004' : 'aceitar', `${N3}, 2.4; ${N1}, VB01-05`, 'ONB-R27-07 e 11');
  add('de-2026.simples.sem-IBSCBS', devolucao({ data, crt: '1', chave: chaves.simples, itens: [itemSimples({ cfop: '1202' })] }), 'aceitar', exc, 'ONB-R27-11');
  add('de-2027.simples.espelho-so-CST', devolucao({ data, crt: '1', chave: chaves.simples2027, itens: [itemSimples({ cfop: '1202', ibscbs: 'cst', comVItem: true })] }), 'aceitar', `${N3}, 2.4`, 'ONB-R27-11');
  add('de-2026.mei.sem-IBSCBS', devolucao({ data, crt: '4', chave: chaves.mei, itens: [itemSimples({ csosn: '900', cfop: '1202' })] }), 'aceitar', `${N3}, p. 7`, 'ONB-R27-11');
  return lista;
}

/** Todos os casos que não dependem de nota emitida antes (os das notas de devolução e eventos nascem na execução). */
export function casosFixos() {
  return Object.fromEntries([DATAS.d2026, DATAS.jan, DATAS.abr].map((data) => [data.id, [...casosSimples(data), ...casosRegular(data)]]));
}

// ------------------------------------------------------------------------------------------------ leitura do resultado

/** Resumo estável de uma resposta: `aceito`, ou o código do emissor com as regras citadas. É o que a linha de base compara. */
export function resumir(status, corpo) {
  if ((status === 200 || status === 201) && typeof corpo?.estado === 'string') return ['autorizado', 'registrado'].includes(corpo.estado) ? 'aceito' : `estado ${corpo.estado}`;
  const detalhes = Array.isArray(corpo?.detalhes) ? corpo.detalhes : Array.isArray(corpo?.detail) ? corpo.detail : [];
  const partes = detalhes.map((d) => {
    if (Array.isArray(d.loc)) return `${d.type}:${d.loc.filter((x) => x !== 'body').join('.')}`;
    const codigo = /\((?:rejeição )?(\d{3,4})(?:[:)/; ]|$)/u.exec(d.regra ?? '')?.[1] ?? /\b(\d{3,4}):/u.exec(d.regra ?? '')?.[1];
    return `${d.tag ?? d.campo ?? d.capacidade ?? '?'}${codigo ? `(${codigo})` : ''}`;
  });
  const codigo = corpo?.codigo ?? (typeof corpo?.detail === 'string' ? corpo.detail : `http_${status}`);
  const unicas = [...new Set(partes)].sort();
  // Corpo inteiro fora do formato: a lista passa de dezenas de campos; o pedido e a resposta guardados têm todos.
  if (Array.isArray(corpo?.detail) && unicas.length > 5) return `formato recusado (${unicas.length} campos)`;
  return `${codigo}${unicas.length ? `[${unicas.join(', ')}]` : ''}`;
}

/** Compara o que o emissor fez com o que a fonte manda. Recusa certa pelo motivo errado NÃO conta como certa. */
export function julgar(norma, resultado) {
  const aceitou = resultado === 'aceito';
  if (norma === 'mesmo-formato') return aceitou ? 'certo' : 'DZ23 e emissor não falam o mesmo formato';
  if (norma === 'orientacao') return aceitou ? 'aceita, embora a NT peça outra coisa' : 'recusa';
  if (norma === 'nao-confirmado') return 'regra não confirmada na fonte';
  if (norma === 'nao-medivel') return aceitou ? 'emite, mas o total de 2027 NÃO foi provado' : 'recusa';
  if (norma === 'aceitar') return aceitou ? 'certo' : 'ERRADO: recusa nota certa';
  const esperados = norma.slice('recusar:'.length).split('+');
  if (aceitou) return 'ERRADO: aceita nota errada';
  const partes = /\[(.*)\]$/u.exec(resultado)?.[1].split(', ') ?? [resultado];
  const cita = (parte, codigo) => (/^\d+$/u.test(codigo) ? parte.endsWith(`(${codigo})`) : parte.replace(/\(\d+\)$/u, '') === codigo);
  const achados = esperados.filter((codigo) => partes.some((parte) => cita(parte, codigo)));
  if (achados.length < esperados.length) return 'recusa, mas por OUTRO motivo';
  return partes.every((parte) => esperados.some((codigo) => cita(parte, codigo))) ? 'certo' : 'recusa certa, com outro motivo junto';
}

// ------------------------------------------------------------------------------------------------ Python que acompanha a prova

const PY_GUARDIAO = String.raw`"""Sobe o emissor com a rede fechada: só loopback. Não altera nenhum arquivo dele."""
import asyncio, ipaddress, json, os, sys

TENTATIVAS = []


def _local(host):
    if host in (None, "", b""):
        return True
    texto = (host.decode() if isinstance(host, bytes) else str(host)).split("%", 1)[0]
    if texto.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(texto).is_loopback
    except ValueError:
        return False


def _recusar(evento, destino):
    TENTATIVAS.append([evento, str(destino)])
    with open(os.environ["A4_LOG_REDE"], "a", encoding="utf-8") as log:
        log.write(json.dumps([evento, str(destino)]) + "\n")
    raise PermissionError(f"R27-A4: saida da maquina bloqueada ({evento} {destino})")


def _gancho(evento, args):
    if evento in ("socket.connect", "socket.sendto", "socket.sendmsg", "socket.bind"):
        endereco = args[1]
        if isinstance(endereco, tuple) and not _local(endereco[0]):
            _recusar(evento, endereco[0])
    elif evento in ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr"):
        if not _local(args[0]):
            _recusar(evento, args[0])
    elif evento in ("subprocess.Popen", "os.system", "os.exec", "os.spawn", "os.startfile"):
        _recusar(evento, "processo")


sys.addaudithook(_gancho)
if sys.platform == "win32":
    # O laco padrao do Windows conecta sem passar pelo evento de auditoria; o seletor passa.
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())


def testar_trava():
    import socket
    import subprocess

    import httpx

    def tcp():
        socket.create_connection(("1.1.1.1", 443), timeout=3)

    def udp():
        socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"x", ("8.8.8.8", 53))

    async def laco():
        await asyncio.open_connection("1.1.1.1", 443)

    async def cliente():
        async with httpx.AsyncClient(timeout=3) as c:
            await c.get("https://1.1.1.1/")

    def emissor():
        from app.core.rede_real import exigir_rede_real

        exigir_rede_real("SEFAZ")

    casos = {
        "conexao direta por IP": tcp,
        "DNS da SEFAZ": lambda: socket.getaddrinfo("nfe.fazenda.gov.br", 443),
        "HTTP sincrono para a SEFAZ": lambda: httpx.get("https://nfe.fazenda.gov.br/", timeout=3),
        "HTTP assincrono por IP": lambda: asyncio.run(cliente()),
        "laco do asyncio por IP": lambda: asyncio.run(laco()),
        "UDP": udp,
        "outro programa (curl)": lambda: subprocess.run(["curl", "https://nfe.fazenda.gov.br/"]),
        "trava do proprio emissor": emissor,
    }
    saida = {}
    for nome, acao in casos.items():
        antes = len(TENTATIVAS)
        try:
            acao()
            saida[nome] = "PASSOU PARA FORA"
        except Exception as exc:
            # Biblioteca pode trocar a excecao; o que prova a trava e a tentativa registrada por ela.
            vista = len(TENTATIVAS) > antes or type(exc).__name__ == "RedeRealBloqueada"
            saida[nome] = "bloqueado" if vista else f"falhou por outro motivo: {type(exc).__name__}: {exc}"
    print(json.dumps(saida, ensure_ascii=False))


def certificado(destino, relogio):
    from datetime import datetime

    import time_machine
    from cryptography.hazmat.primitives.serialization import BestAvailableEncryption, pkcs12

    # O certificado nasce no relogio do primeiro caso: gerado no dia de hoje, ainda nao valeria nele.
    time_machine.travel(datetime.fromisoformat(relogio), tick=True).start()
    from tests.icp_sintetica import PADRAO, chave_rsa

    chave = chave_rsa()
    titular = PADRAO.titular(chave, cnpj=os.environ["A4_CNPJ"], dias_validade=700)
    pfx = pkcs12.serialize_key_and_certificates(b"a4", chave, titular, [PADRAO.ac], BestAvailableEncryption(os.environ["A4_SENHA"].encode()))
    with open(os.path.join(destino, "a1.pfx"), "wb") as f:
        f.write(pfx)
    with open(os.path.join(destino, "raiz.pem"), "w", encoding="ascii") as f:
        f.write(PADRAO.raiz_pem)


def migrar():
    from alembic.config import main

    main(["upgrade", "head"])


def servir(porta, relogio):
    from datetime import datetime

    import time_machine
    import uvicorn

    import app.main  # importa antes de mudar o relogio

    with open(os.environ["A4_LOG_REDE"] + ".pid", "w") as f:
        f.write(str(os.getpid()))
    time_machine.travel(datetime.fromisoformat(relogio), tick=True).start()
    servidor = uvicorn.Server(uvicorn.Config(app.main.criar_app(), host="127.0.0.1", port=porta, loop="none", log_level="warning"))
    asyncio.run(servidor.serve())


def producao(entrada, saida):
    """As mesmas conferencias com as datas de PRODUCAO, sem rota, sem banco e sem transmissao."""
    from app.contrato_v2.numeracao import PedidoV2NumeradoIn
    from app.contrato_v2.pedido import converter
    from app.core.catalogo_erros import ErroDeCliente
    from pydantic import ValidationError

    respostas = {}
    for c in json.load(open(entrada, encoding="utf-8")):
        try:
            converter(PedidoV2NumeradoIn.model_validate({**c["corpo"], "ambiente": "producao"}), modelo_codigo={"nfe": "55", "nfce": "65"}[c["modelo"]])
            respostas[c["id"]] = {"aceito": True}
        except ErroDeCliente as exc:
            respostas[c["id"]] = {"codigo": str(exc.codigo), "detalhes": exc.extras.get("detalhes", [])}
        except ValidationError as exc:
            respostas[c["id"]] = {"detail": [{"loc": ["body", *e["loc"]], "type": e["type"]} for e in exc.errors()]}
    json.dump(respostas, open(saida, "w", encoding="utf-8"), ensure_ascii=False, default=str)


def validar(entrada, saida, oficial):
    """XSD: o do emissor (documento processado) e o oficial vigente (so a NFe assinada, com e sem os campos do Simples)."""
    from pathlib import Path

    from lxml import etree

    base = Path("src/notasbr/schemas")
    ns = "{http://www.portalfiscal.inf.br/nfe}"
    esquemas = {"nfe": "nfe-4.00/procNFe_v4.00.xsd", "nfce": "nfe-4.00/procNFe_v4.00.xsd", "mdfe": "mdfe-3.00/procMDFe_v3.00.xsd", "dce": "dce-1.00/procDCe_v1.00.xsd"}
    prontos = {}

    def esquema(caminho):
        if caminho not in prontos:
            prontos[caminho] = etree.XMLSchema(etree.parse(str(caminho)))
        return prontos[caminho]

    def passa(caminho, raiz):
        x = esquema(caminho)
        return "passa" if x.validate(raiz) else "NAO PASSA: " + str(x.error_log[0].message)[:300]

    respostas = {}
    for c in json.load(open(entrada, encoding="utf-8")):
        raiz = etree.parse(c["xml"]).getroot()
        r = {"emissor": passa(base / esquemas[c["modelo"]], raiz)}
        if oficial and c["modelo"] in ("nfe", "nfce"):
            nfe = etree.fromstring(etree.tostring(raiz if raiz.tag == ns + "NFe" else raiz.find(ns + "NFe")))
            r["oficial"] = passa(Path(oficial) / "nfe_v4.00.xsd", nfe)
            if ".simples." in c["id"]:
                for prod in nfe.iter(ns + "prod"):
                    if prod.find(ns + "cAtivSN") is not None:
                        continue  # O emissor ja escreveu o campo: nao repetir.
                    campo = etree.Element(ns + "cAtivSN")
                    campo.text = "01"
                    depois = [f for f in prod if etree.QName(f).localname in ("DI", "detExport", "xPed", "nItemPed", "nFCI", "rastro")]
                    prod.insert(list(prod).index(depois[0]) if depois else len(prod), campo)
                r["oficial_com_cAtivSN"] = passa(Path(oficial) / "nfe_v4.00.xsd", nfe)
                # Contraprova: com um codigo que nao existe, o esquema tem de reprovar.
                next(nfe.iter(ns + "cAtivSN")).text = "05"
                if passa(Path(oficial) / "nfe_v4.00.xsd", nfe) == "passa":
                    raise SystemExit("o esquema oficial aceitou cAtivSN 05: a validacao nao vale")
        respostas[c["id"]] = r
    json.dump(respostas, open(saida, "w", encoding="utf-8"), ensure_ascii=False)


if __name__ == "__main__":
    modo, *resto = sys.argv[1:]
    {"trava": testar_trava, "certificado": certificado, "migrar": migrar, "producao": producao, "validar": validar,
     "servir": lambda p, r: servir(int(p), r)}[modo](*resto)
`;

const PY_DEPENDENCIAS = 'import tomllib,sys;d=tomllib.load(open(sys.argv[1],"rb"));print("\\n".join(d["project"]["optional-dependencies"]["app"]))';

// ------------------------------------------------------------------------------------------------ guarda dos caminhos

function dentroDe(filho, pai) {
  const relativo = path.relative(pai, filho);
  return relativo === '' || (!relativo.startsWith('..') && !path.isAbsolute(relativo));
}

/** A pasta de trabalho nunca fica dentro do repositório do emissor nem do DZ23, e só é usada se for nova ou já for desta prova. */
export function conferirPasta(pasta, repositorioDoEmissor, raizDz23 = RAIZ_DZ23) {
  const alvo = path.resolve(pasta);
  for (const [nome, raiz] of [['do emissor', repositorioDoEmissor], ['do DZ23', raizDz23]]) {
    const real = existsSync(raiz) ? realpathSync(raiz) : path.resolve(raiz);
    if (dentroDe(alvo, real) || dentroDe(real, alvo)) throw new Error(`A pasta de trabalho não pode ficar dentro (nem em volta) do repositório ${nome}: ${alvo}`);
  }
  if (existsSync(alvo) && readdirSync(alvo).length > 0 && !existsSync(path.join(alvo, MARCA))) throw new Error(`A pasta ${alvo} já existe e não é desta prova. Escolha uma pasta nova.`);
  return alvo;
}

/** A prova só fala com o próprio computador. */
export function conferirEndereco(url) {
  const { hostname, protocol } = new URL(url);
  if (protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) throw new Error(`Endereço fora desta máquina: ${url}`);
  return url;
}

// ------------------------------------------------------------------------------------------------ execução

/** O emissor aceita 120 emissões por minuto e responde 429 antes de olhar a nota: espera e repete, para a cota não virar "recusa". */
async function semEstourarACota(pedir) {
  for (let vez = 1; ; vez += 1) {
    const r = await pedir();
    if (r.status !== 429 || vez === 3) return r;
    await esperar((Number(r.headers.get('retry-after')) || 60) * 1000 + 500);
  }
}

function rodar(comando, argumentos, opcoes = {}) {
  const r = spawnSync(comando, argumentos, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opcoes });
  if (r.error || r.status !== 0) throw new Error(`${path.basename(comando)} ${argumentos.slice(0, 4).join(' ')} falhou: ${r.error?.message ?? (r.stderr || r.stdout).slice(-2500)}`);
  return r.stdout.trim();
}

const portaLivre = () => new Promise((ok, erro) => {
  const s = createServer();
  s.once('error', erro);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
});
const esperar = (ms) => new Promise((ok) => { setTimeout(ok, ms); });
const sha256 = (arquivo) => createHash('sha256').update(readFileSync(arquivo)).digest('hex');

class Prova {
  constructor(opcoes) {
    this.o = opcoes;
    this.contêineres = [];
    this.servidor = null;
    this.casos = [];
    this.xmls = [];
    this.chaves = {};
    this.referencias = {};
  }

  preparar() {
    const { pasta, emissor, commit } = this.o;
    mkdirSync(pasta, { recursive: true });
    writeFileSync(path.join(pasta, MARCA), 'Pasta criada por backend/scripts/provas/open-notas-local.mjs. Pode apagar.\n');
    const git = (...a) => rodar('git', ['--no-optional-locks', '-C', emissor, ...a]);
    this.commit = git('rev-parse', '--verify', `${commit}^{commit}`);
    this.raiz = path.join(pasta, 'emissor');
    const feito = path.join(pasta, 'commit.txt');
    let anterior = null;
    try { anterior = readFileSync(feito, 'utf8'); } catch (erro) { if (erro.code !== 'ENOENT') throw erro; }
    if (anterior !== this.commit) {
      rmSync(this.raiz, { recursive: true, force: true });
      mkdirSync(this.raiz);
      git('archive', '--format=tar', '-o', path.join(pasta, 'emissor.tar'), this.commit);
      rodar(process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar', ['-xf', path.join(pasta, 'emissor.tar'), '-C', this.raiz]);
      rmSync(path.join(pasta, 'emissor.tar'));
      writeFileSync(feito, this.commit);
    }
    if (existsSync(path.join(this.raiz, '.git'))) throw new Error('A cópia não pode ter .git.');
    this.openapi = sha256(path.join(this.raiz, 'openapi.json'));
    const venv = path.join(pasta, 'venv');
    this.python = path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    if (!existsSync(path.join(pasta, 'pacotes.txt'))) {
      const [exe, ...pre] = this.o.python;
      rodar(exe, [...pre, '-m', 'venv', venv]);
      const dependencias = rodar(this.python, ['-c', PY_DEPENDENCIAS, path.join(this.raiz, 'pyproject.toml')]).split(/\r?\n/u);
      rodar(this.python, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '--no-cache-dir', '--index-url', 'https://pypi.org/simple', ...dependencias, 'time-machine==3.6.0']);
      writeFileSync(path.join(pasta, 'pacotes.txt'), rodar(this.python, ['-m', 'pip', 'freeze']));
    }
    this.guardiao = path.join(pasta, 'guardiao.py');
    writeFileSync(this.guardiao, PY_GUARDIAO);
    this.logRede = path.join(pasta, 'rede.log');
    writeFileSync(this.logRede, '');
  }

  subirBancos() {
    const senha = randomBytes(12).toString('hex');
    const nome = `${this.o.nome}-${randomBytes(3).toString('hex')}`;
    const docker = (...a) => rodar('docker', a);
    const criar = (sufixo, ...a) => { this.contêineres.push(`${nome}-${sufixo}`); docker('run', '-d', '--rm', '--name', `${nome}-${sufixo}`, ...a); };
    criar('pg', '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_USER=a4', '-e', `POSTGRES_PASSWORD=${senha}`, '-e', 'POSTGRES_DB=a4', '-p', '127.0.0.1::5432', 'postgres:16-alpine');
    criar('redis', '-p', '127.0.0.1::6379', 'redis:7-alpine');
    const porta = (sufixo, interna) => docker('port', `${nome}-${sufixo}`, interna).split(':').at(-1).trim();
    // Só o indispensável do ambiente: nenhuma variável do usuário (nem segredo) chega ao emissor.
    const herdadas = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'WINDIR', 'HOME', 'LANG'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
    this.senhaA1 = randomBytes(12).toString('hex');
    this.ambiente = {
      ...herdadas, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: [this.raiz, path.join(this.raiz, 'src')].join(path.delimiter), A4_LOG_REDE: this.logRede,
      A4_CNPJ: CNPJ_SINTETICO, A4_SENHA: this.senhaA1, ENVIRONMENT: 'test', SIMULACAO_FISCAL_HABILITADA: 'true', NFSE_ADAPTER: 'mock', ADMIN_BOOTSTRAP_ABERTO: 'true', LOG_JSON: 'false',
      LOG_LEVEL: 'WARNING', MASTER_ENCRYPTION_KEY: randomBytes(32).toString('base64'), DATABASE_URL: `postgresql+asyncpg://a4:${senha}@127.0.0.1:${porta('pg', '5432')}/a4`,
      REDIS_URL: `redis://127.0.0.1:${porta('redis', '6379')}/0`,
    };
    this.contêinerPg = `${nome}-pg`;
  }

  py(...a) { return rodar(this.python, [this.guardiao, ...a], { cwd: this.raiz, env: this.ambiente, timeout: 600_000 }); }

  async prontoParaServir() {
    for (let i = 0; i < 60; i += 1) {
      if (spawnSync('docker', ['exec', this.contêinerPg, 'pg_isready', '-h', '127.0.0.1', '-U', 'a4', '-d', 'a4']).status === 0) break;
      await esperar(500);
    }
    this.trava = JSON.parse(this.py('trava').split(/\r?\n/u).at(-1));
    const furos = Object.entries(this.trava).filter(([, v]) => v !== 'bloqueado');
    if (furos.length) throw new Error(`A trava de rede não segurou tudo; nada foi rodado: ${JSON.stringify(furos)}`);
    writeFileSync(this.logRede, '');
    this.py('certificado', this.o.pasta, DATAS.d2026.relogio);
    this.ambiente.CERTIFICADO_RAIZES_SINTETICAS_PEM = readFileSync(path.join(this.o.pasta, 'raiz.pem'), 'ascii');
    this.py('migrar');
  }

  async ligar(relogio) {
    await this.desligar();
    const porta = await portaLivre();
    this.url = conferirEndereco(`http://127.0.0.1:${porta}`);
    const log = createWriteStream(path.join(this.o.pasta, 'servidor.log'), { flags: 'a' });
    this.servidor = spawn(this.python, [this.guardiao, 'servir', String(porta), relogio], { cwd: this.raiz, env: this.ambiente, stdio: ['ignore', 'pipe', 'pipe'] });
    this.servidor.stdout.pipe(log);
    this.servidor.stderr.pipe(log);
    for (let i = 0; i < 240; i += 1) {
      if (this.servidor.exitCode !== null) break;
      const vivo = await fetch(`${this.url}/v2/version`).then((r) => r.ok, () => false);
      if (vivo) return;
      await esperar(500);
    }
    throw new Error(`O emissor não subiu. Veja ${path.join(this.o.pasta, 'servidor.log')}`);
  }

  async desligar() {
    const processo = this.servidor;
    this.servidor = null;
    if (!processo || processo.exitCode !== null || processo.signalCode !== null) return;
    const fim = new Promise((ok) => { processo.once('exit', ok); });
    processo.kill();
    await fim;
  }

  async http(metodo, rota, corpo, cabecalhos = {}) {
    const formulario = corpo instanceof FormData;
    const r = await semEstourarACota(() => fetch(`${this.url}${rota}`, {
      method: metodo, headers: { ...(this.chaveApi ? { 'X-API-Key': this.chaveApi } : {}), ...(corpo && !formulario ? { 'content-type': 'application/json' } : {}), ...cabecalhos },
      body: corpo ? (formulario ? corpo : JSON.stringify(corpo)) : undefined, redirect: 'error',
    }));
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* XML ou texto */ }
    return { status: r.status, json, texto };
  }

  async exigir(...a) {
    const r = await this.http(...a);
    if (r.status >= 300) throw new Error(`Preparação do emissor falhou em ${a[1]}: ${r.status} ${r.texto.slice(0, 600)}`);
    return r.json;
  }

  async cadastrar() {
    const tenant = await this.exigir('POST', '/v1/tenants', { slug: `r27-a4-${randomBytes(3).toString('hex')}`, nome: 'Empresa SINTETICA' });
    this.chaveApi = tenant.api_key;
    this.chaveApi = (await this.exigir('POST', '/v1/me/rotacionar-chave', { escopos: ['leitura', 'emissao'] })).api_key;
    const a1 = new FormData();
    a1.append('arquivo', new Blob([readFileSync(path.join(this.o.pasta, 'a1.pfx'))], { type: 'application/x-pkcs12' }), 'a1.pfx');
    a1.append('senha', this.senhaA1);
    a1.append('apelido', 'a1');
    await this.exigir('POST', '/v1/me/certificados', a1);
    await this.exigir('PUT', '/v1/me/config-fiscal', {
      municipio_ibge: '3550308', uf: 'SP', ambiente: 'homologacao', codigo_tributacao_nacional: '010701', serie_dps: '1', aliquota_iss: 0.05,
      // O emissor exige o regime declarado; estes são os valores que ele presumia na linha de base.
      regime_tributario: 1, simples_nacional: true,
    });
    this.versao = await this.exigir('GET', '/v2/version');
    this.capacidades = await this.exigir('GET', '/v2/capacidades');
  }

  guardar(c, resposta, extra = {}) {
    const resultado = resumir(resposta.status, resposta.json);
    const linha = { ...c, status: resposta.status, resposta: resposta.json ?? resposta.texto.slice(0, 1000), resultado, julgamento: julgar(c.norma, resultado), ...extra };
    this.casos.push(linha);
    return linha;
  }

  async emitir(c) {
    const resposta = await this.http('POST', `/v2/${c.modelo}/documentos`, c.corpo, { 'Idempotency-Key': c.corpo.referencia });
    const linha = this.guardar(c, resposta);
    if (linha.resultado === 'aceito') await this.baixarXml(linha, c.modelo, c.corpo.referencia);
    return linha;
  }

  async baixarXml(linha, modelo, ref) {
    const xml = await this.http('GET', `/v2/${modelo}/documentos/${ref}/xml`);
    if (xml.status !== 200) { linha.xml = `http ${xml.status}`; return; }
    const arquivo = path.join(this.o.saida, 'xml', `${linha.id}.xml`);
    writeFileSync(arquivo, xml.texto);
    linha.xml = path.basename(arquivo);
    this.xmls.push({ id: linha.id, modelo, xml: arquivo });
  }

  /** Notas que os casos seguintes cancelam, corrigem ou devolvem: as de 31/12/2026 e, em janeiro, duas de 2027. */
  async notasBase(data) {
    const emitir = async (nome, modelo, crt, itens) => {
      const linha = await this.emitir(caso(`6.${data.id}.base.${nome}`, '6-eventos-e-devolucao', modelo, nota({ data, modelo, crt, itens }), 'aceitar', 'nota usada nos eventos e nas devoluções', null));
      if (linha.resultado !== 'aceito') throw new Error(`Nota base ${nome} recusada: ${linha.resultado}`);
      this.chaves[nome] = linha.resposta.chave;
      this.referencias[nome] = { modelo, ref: linha.corpo.referencia };
    };
    if (data.id >= '2027') {
      await emitir('simples2027', 'nfe', '1', [itemSimples({ ibscbs: 'cst' })]);
      await emitir('real2027', 'nfe', '3', [itemRegular(EXEMPLOS.E2, { pis: 'nt', comVItem: false })]);
      return;
    }
    await emitir('simples', 'nfe', '1', [itemSimples()]);
    await emitir('mei', 'nfe', '4', [itemSimples()]);
    await emitir('real', 'nfe', '3', [itemRegular(EXEMPLOS.A26, { pis: 'nt' })]);
    await emitir('cancelar-no-prazo', 'nfe', '1', [itemSimples()]);
    await emitir('cancelar-fora-do-prazo', 'nfe', '1', [itemSimples()]);
    await emitir('cupom', 'nfce', '1', [itemSimples()]);
  }

  async evento(id, nome, tipo, dados, norma, fonte, pedido = null) {
    const { modelo, ref } = this.referencias[nome];
    const corpo = { tipo, idempotencia: `a4-${randomBytes(8).toString('hex')}`, dados };
    const resposta = await this.http('POST', `/v2/${modelo}/documentos/${ref}/eventos`, corpo);
    return this.guardar({ id, grupo: '6-eventos-e-devolucao', modelo, corpo, norma, fonte, pedido }, resposta);
  }

  async nfse(data) {
    const fonte = 'XSD da NFS-e v1.02, totCIBS/vTotNF: em 2027, vLiq + vCBS + vIBSTot';
    for (const [valor, esperado] of [['1000.00', 109976], ['909.30', 100000], ['81.83', 8999]]) {
      const corpo = {
        referencia: referencia(), ambiente: 'simulacao', calculo: calculo(), valor, descricao: 'Servico SINTETICO', competencia: data.id.slice(0, 7), tomador_nome: 'Cliente SINTETICO', tomador_documento: '52998224725',
      };
      const resposta = await this.http('POST', '/v2/nfse-nacional/documentos', corpo, { 'Idempotency-Key': corpo.referencia });
      const linha = this.guardar(caso(`4.${data.id}.nfse.${valor}`, '4-nfse', 'nfse-nacional', corpo, 'nao-medivel', fonte, 'ONB-R27-09'), resposta);
      const xml = await this.http('GET', `/v2/nfse-nacional/documentos/${corpo.referencia}/xml`);
      const ler = (tag) => { const m = new RegExp(`<${tag}>([^<]+)</${tag}>`, 'u').exec(xml.texto); return m ? Math.round(Number(m[1]) * 100) : null; };
      linha.nfse = {
        vTotNF_do_simulador_cents: ler('vTotNF'), vCBS_do_simulador_cents: ler('vCBS'), vTotNF_de_2027_pelo_XSD_cents: data.id < '2027' ? null : esperado,
        total_na_resposta: 'valores' in (resposta.json ?? {}) || JSON.stringify(resposta.json ?? {}).includes('vTotNF'),
      };
      if (xml.status === 200) { linha.xml = `${linha.id}.xml`; writeFileSync(path.join(this.o.saida, 'xml', linha.xml), xml.texto); }
    }
  }

  async transporte(data) {
    // Corpo mínimo do MDF-e de carga própria e da DC-e de pessoa física, no vocabulário do emissor. Sem CBS nem IBS (R-27-14).
    const chaveCarga = this.chaves.simples;
    const mdfe = {
      referencia: referencia(), ambiente: 'simulacao', calculo: calculo(), serie: 1, emitente: { cnpj: CNPJ_SINTETICO, nome: 'EMPRESA SINTETICA', ie: '110042490114', logradouro: 'RUA SINTETICA', numero: '10', bairro: 'CENTRO', municipio_ibge: '3550308', municipio: 'SAO PAULO', uf: 'SP' },
      uf_inicio: 'SP', uf_fim: 'SP', municipios_carregamento: [{ codigo_ibge: '3550308', nome: 'SAO PAULO' }], valor_carga: '1000.00', peso: '10.00', data_emissao: data.dhEmi.slice(0, 19),
      descargas: [{ codigo_ibge: '3509502', nome: 'CAMPINAS', chaves_nfe: [chaveCarga] }], tipo_emitente: '2',
      modal_rodoviario: { veiculo_tracao: { placa: 'ABC1D23', tara: 8500, tipo_rodado: '01', tipo_carroceria: '02', condutores: [{ nome: 'CONDUTOR SINTETICO', cpf: '52998224725' }] } },
    };
    const endereco = { xLgr: 'RUA SINTETICA', nro: '10', xBairro: 'CENTRO', cMun: '4106902', UF: 'PR', CEP: '80010000' };
    const dce = (condicao, emit) => ({
      referencia: referencia(), ambiente: 'simulacao', calculo: calculo(), dhEmi: data.dhEmi, emissor: { tipo: 'marketplace', CNPJ: CNPJ_SINTETICO, xNome: 'MARKETPLACE SINTETICO', Site: 'https://loja.sintetica.example' },
      documento: {
        emit: { ...emit, xNome: 'REMETENTE SINTETICO', condicao, enderEmit: endereco }, dest: { CPF: '52998224725', xNome: 'DESTINATARIO SINTETICO', enderDest: endereco },
        det: [{ prod: { xProd: 'LIVRO USADO', NCM: '49', qCom_dec: '2', vUnCom_dec: '25.00', vProd_cents: 5000 } }], total: { vDC_cents: 5000 }, transp: { modTrans: '0' },
      },
    });
    await this.emitir(caso(`5.${data.id}.mdfe`, '5-mdfe-dce', 'mdfe', mdfe, 'aceitar', 'MOC MDF-e 3.00b e NT 2026.001: nenhum campo de CBS ou IBS', null));
    await this.emitir(caso(`5.${data.id}.dce.pessoa-fisica`, '5-mdfe-dce', 'dce', dce('nao_contribuinte', { CPF: '11144477735' }), 'aceitar', 'Manual DC-e 1.00 e NT 2024.001 v1.40: nenhum campo de CBS ou IBS', null));
    await this.emitir(caso(`5.${data.id}.dce.mei-para-consumidor`, '5-mdfe-dce', 'dce', dce('mei_consumidor_final', { CNPJ: CNPJ_SINTETICO }), data.id < '2027-01-27' ? 'recusar:812' : 'aceitar', 'NT 2024.001 v1.40, C02-30: MEI só em 27/01/2027 (teste: 06/01)', null));
  }

  /** O adaptador e o tradutor DE VERDADE do DZ23, falando por HTTP com o emissor; e o mesmo corpo depois da ponte. */
  async dz23(data) {
    const { tsImport } = await import('tsx/esm/api');
    const ts = (relativo) => tsImport(pathToFileURL(path.join(RAIZ_DZ23, 'backend', relativo)).href, import.meta.url);
    const { dz23Documento } = await ts('tests/fixtures/dz23-documento-fiscal.ts');
    const { OpenNotasV2Adapter } = await ts('api/src/fiscal/providers/open-notas/index.ts');
    const { toOpenNotasV2 } = await ts('api/src/fiscal/providers/open-notas/v2/envelope.mapper.ts');
    const { translateDz23ToOpenNotasV2 } = await ts('api/src/fiscal/providers/open-notas/v2/translate/index.ts');
    let troca = null;
    const adaptador = new OpenNotasV2Adapter({
      mode: 'simulador', baseUrl: this.url, timeoutMs: 60_000,
      fetch: async (url, init) => {
        conferirEndereco(String(url));
        const r = await semEstourarACota(() => fetch(url, init).catch((e) => {
          // Conexão guardada que o emissor já fechou por ociosidade: nada foi lido do outro lado, e a prova pede de novo uma vez.
          if (e.cause?.code !== 'ECONNRESET') throw e;
          return fetch(url, init);
        }));
        const texto = await r.clone().text();
        let json = null;
        try { json = JSON.parse(texto); } catch { /* sem JSON */ }
        troca ??= { corpo: init.body ? JSON.parse(init.body) : null, status: r.status, json, texto };
        return r;
      },
    });
    const ctx = { tenantId: 't-SINTETICO', companyId: 'e-SINTETICO', establishmentId: '0c5a0000-0000-4000-8000-00000000e001', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: this.chaveApi, baseUrl: this.url } };
    const medir = async (acao) => { troca = null; const visto = await acao().then((v) => `estado ${v.status}`, (e) => `${e.code ?? e.name}: ${e.message}`.slice(0, 300)); return { ...troca, visto }; };
    const documento = (spec, crt, reforma) => {
      const d = JSON.parse(JSON.stringify(dz23Documento(spec)));
      d.dataFato = data.id;
      d.identificacao.dhEmi = data.dhEmi;
      for (const p of d.identificacao.pagamentos) p.vencimento = data.id;
      if (crt) { d.estabelecimento.crt = crt; if (crt === '4') d.estabelecimento.regime = 'mei'; }
      if (reforma) for (const i of d.itens) { i.reforma = { cst: '000', cClassTrib: '000001' }; i.cclasstrib = '000001'; }
      return d;
    };
    const venda = [{ quantidade: '1', unitario: 100000, pis: false }];
    const exige = data.id >= '2027-04-26';
    const lista = [
      ['simples.sem-IBSCBS', 'nfe', documento({ simples: true, destinatario: 'pf', itens: venda }), 'aceitar'],
      ['simples.so-CST', 'nfe', documento({ simples: true, destinatario: 'pf', itens: venda }, '1', true), exige ? 'recusar:1004' : 'aceitar'],
      ['mei.sem-IBSCBS', 'nfe', documento({ simples: true, destinatario: 'pf', itens: venda }, '4'), 'aceitar'],
      ['simples.sem-IBSCBS', 'nfce', documento({ simples: true, modelo: 'nfce', destinatario: 'nao_identificado', itens: venda, pagamentos: [{ forma: 'dinheiro', valorCents: 100000 }] }), 'aceitar'],
      ['simples.so-CST', 'nfce', documento({ simples: true, modelo: 'nfce', destinatario: 'nao_identificado', itens: venda, pagamentos: [{ forma: 'dinheiro', valorCents: 100000 }] }, '1', true), exige ? 'recusar:1004' : 'aceitar'],
      ['mei.sem-IBSCBS', 'nfce', documento({ simples: true, modelo: 'nfce', destinatario: 'nao_identificado', itens: venda, pagamentos: [{ forma: 'dinheiro', valorCents: 100000 }] }, '4'), 'aceitar'],
    ];
    for (const [nome, modelo, doc, norma] of lista) {
      const id = `0.${data.id}.${modelo}.${nome}`;
      const r = await medir(() => adaptador.issue(ctx, { type: modelo, reference: referencia(), document: doc }));
      const base = { grupo: '0-corpo-do-dz23', modelo, fonte: 'contrato v2 do emissor (openapi.json)', pedido: 'ONB-R27-13' };
      this.guardar({ id: `${id}.como-sai-do-DZ23`, ...base, corpo: r.corpo, norma: 'mesmo-formato' }, r, { dz23_viu: r.visto });
      // Desde a B0 o adaptador já manda o corpo do emissor; a ponte continua partindo do envelope interno, como na rodada da A4.
      const envelope = toOpenNotasV2(translateDz23ToOpenNotasV2(doc, modelo), modelo, { reference: referencia(), replaces: null, environment: 'simulacao' });
      for (const [sufixo, limpar] of [['com-a-ponte', false], ['com-a-ponte-e-sem-totais-zerados', true]]) {
        const corpo = { ...traduzirParaOEmissor(envelope, { limpar }), referencia: referencia() };
        await this.emitir({ id: `${id}.${sufixo}`, ...base, corpo, norma });
      }
    }
    if (data !== DATAS.d2026) return;
    const { buildDceDocument } = await ts('api/src/fiscal/dce/dce-document.builder.ts');
    const dceFixtures = await ts('tests/helpers/dce-fixtures.ts');
    const entrada = dceFixtures.documentInput({ issuedAt: data.dhEmi, factDate: data.id });
    entrada.issuer = { ...entrada.issuer, cnpj: CNPJ_SINTETICO };
    const outros = [
      ['dce', () => adaptador.issue(ctx, { type: 'dce', reference: referencia(), document: buildDceDocument(entrada) })],
      ['nfse_nacional', () => adaptador.issue(ctx, { type: 'nfse_nacional', reference: referencia(), document: documento({ modelo: 'nfse_nacional' }) })],
      ['mdfe', () => this.mdfeDoDz23(ts, adaptador, ctx, data)],
      ['saude', () => adaptador.healthCheck(ctx).then((h) => ({ status: `${h.status}: ${h.message}` }))],
      ['capacidades', () => adaptador.loadCapabilities(ctx).then((c) => ({ status: `${c.capabilities.documentTypes.length} modelos com motor` }))],
      ['cancelamento', () => adaptador.cancel(ctx, { type: 'nfe', reference: this.referencias.simples.ref, justification: 'Cancelamento SINTETICO da prova', eventKey: `a4-${randomBytes(8).toString('hex')}` })],
      ['carta-de-correcao', () => adaptador.correctionLetter(ctx, { reference: this.referencias.simples.ref, text: 'Correcao SINTETICA da prova local' })],
    ];
    for (const [nome, acao] of outros) {
      const r = await medir(acao);
      this.guardar({ id: `0.${data.id}.${nome}.como-sai-do-DZ23`, grupo: '0-corpo-do-dz23', modelo: nome, corpo: r.corpo ?? null, norma: 'mesmo-formato', fonte: 'contrato v2 do emissor (openapi.json)', pedido: 'ONB-R27-13' },
        { status: r.status ?? 0, json: r.json ?? null, texto: r.texto ?? r.visto }, { dz23_viu: r.visto, ...(r.corpo ? {} : { resultado: r.visto }) });
    }
  }

  async mdfeDoDz23(ts, adaptador, ctx, data) {
    const { createMdfeOriginReader, mdfePreviewHash } = await ts('api/src/fiscal/manifest/index.ts');
    const f = await ts('tests/helpers/manifest-fixtures.ts');
    const contexto = (estabelecimento) => ({ ...ctx, establishmentId: estabelecimento });
    const providers = {
      forIssue: async (_s, i) => ({ client: adaptador, providerId: 'open_notas_br', environment: 'simulacao', context: contexto(i.establishmentId) }),
      forDocument: async (_s, d) => ({ client: adaptador, providerId: 'open_notas_br', environment: d.environment, context: contexto(d.establishmentId) }),
    };
    const h = f.mdfeHarness({ providers, now: new Date(data.dhEmi) });
    const frota = await f.seedFleet(h.manifests);
    const { manifest } = await h.service.create(f.manifestCtx(), { ...f.cargaPropriaInput({ tractor: frota.tractor.id, driver: frota.driver1.id }, { factDate: data.id }), idempotencyKey: 'r27-a4-manifesto-SINTETICO' });
    const origem = await createMdfeOriginReader(h.manifests).read(undefined, { tenantId: f.TENANT, companyId: f.COMPANY_A }, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
    const { document } = await h.issuance.issue(f.fiscalCtx(), {
      origin: { kind: 'manifesto', id: manifest.id }, type: 'mdfe', establishmentId: manifest.establishmentId, previewHash: mdfePreviewHash(origem.payload), idempotencyKey: 'r27-a4-emissao-SINTETICO',
    });
    return document;
  }

  async rodarTudo() {
    const fixos = casosFixos();
    await this.ligar(DATAS.d2026.relogio);
    await this.cadastrar();
    await this.notasBase(DATAS.d2026);
    for (const c of fixos[DATAS.d2026.id]) await this.emitir(c);
    await this.nfse(DATAS.d2026);
    await this.transporte(DATAS.d2026);
    await this.dz23(DATAS.d2026);

    await this.ligar(DATAS.virada.relogio);
    const just = { justificativa: 'Cancelamento SINTETICO na virada do ano' };
    await this.evento('6.2027-01-01.cancelar-NFe-de-2026.14h-depois', 'cancelar-no-prazo', 'cancelamento', just, 'aceitar', 'Ajuste SINIEF 07/05, cláusula 12: 24 horas (citado pelo emissor)');
    await this.evento('6.2027-01-01.cancelar-NFCe-de-2026.14h-depois', 'cupom', 'cancelamento', just, 'nao-confirmado', 'o emissor não declara prazo para a NFC-e; a rejeição 501 é da SEFAZ', 'ONB-R27-15');

    for (const data of [DATAS.jan, DATAS.abr]) {
      await this.ligar(data.relogio);
      if (data === DATAS.jan) await this.notasBase(data);
      for (const c of fixos[data.id]) await this.emitir(c);
      await this.evento(`6.${data.id}.cancelar-NFe-de-2026.fora-do-prazo`, 'cancelar-fora-do-prazo', 'cancelamento', just, 'recusar:EVENTO_FORA_DO_PRAZO', 'Ajuste SINIEF 07/05, cláusula 12: 24 horas (citado pelo emissor)');
      const cce = { correcao: `Correcao SINTETICA da nota de 2026 feita em ${data.id}` };
      await this.evento(`6.${data.id}.carta-de-correcao-de-2026`, 'real', 'carta_correcao', cce, data === DATAS.jan ? 'aceitar' : 'nao-confirmado', data === DATAS.jan ? 'a correção não toca em imposto' : 'o emissor não declara prazo para a carta de correção', data === DATAS.jan ? null : 'ONB-R27-15');
      for (const c of casosDevolucao(data, this.chaves)) await this.emitir(c);
      await this.nfse(data);
      await this.transporte(data);
      await this.dz23(data);
    }
    // Pedido de homologação de verdade: tem de parar dentro da máquina.
    const alvo = casosFixos()[DATAS.jan.id][0].corpo;
    const homologacao = { ...alvo, ambiente: 'homologacao', referencia: referencia(), dhEmi: DATAS.abr.dhEmi };
    const r = await this.http('POST', '/v2/nfe/documentos', homologacao, { 'Idempotency-Key': homologacao.referencia });
    this.homologacao = { status: r.status, resultado: resumir(r.status, r.json), resposta: r.json ?? r.texto.slice(0, 600) };
    // Produção com TUDO ligado na cópia (modelo habilitado e chave com o escopo): mostra se a venda de janeiro consegue sair.
    spawnSync('docker', ['exec', this.contêinerPg, 'psql', '-U', 'a4', '-d', 'a4', '-c', `UPDATE tenants SET producao_modelos='["nfe","nfce"]', api_key_escopos='["leitura","emissao","producao"]'`]);
    const producao = { ...casosFixos()[DATAS.abr.id][0].corpo, ambiente: 'producao' };
    const p = await this.http('POST', '/v2/nfe/documentos', producao, { 'Idempotency-Key': producao.referencia });
    this.producaoPelaRota = { status: p.status, resultado: resumir(p.status, p.json), resposta: p.json ?? p.texto.slice(0, 600) };
    this.conexoes = this.conexoesDoServidor();
    await this.desligar();
  }

  conexoesDoServidor() {
    if (process.platform !== 'win32') return 'conferido só no Windows';
    const pid = readFileSync(`${this.logRede}.pid`, 'utf8').trim();
    const linhas = rodar('netstat', ['-ano']).split(/\r?\n/u).map((l) => l.trim().split(/\s+/u)).filter((c) => c.at(-1) === pid);
    return { total: linhas.length, fora_da_maquina: linhas.filter((c) => !/^(127\.0\.0\.1|\[::1\]):/u.test(c[1]) || !/^(127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]|\*):/u.test(c[2])).map((c) => c.join(' ')) };
  }

  conferirForaDoServidor() {
    const arquivo = (nome) => path.join(this.o.pasta, nome);
    const notas = this.casos.filter((c) => (c.modelo === 'nfe' || c.modelo === 'nfce') && c.corpo?.itens);
    writeFileSync(arquivo('producao-entrada.json'), JSON.stringify(notas.map(({ id, modelo, corpo }) => ({ id, modelo, corpo }))));
    this.py('producao', arquivo('producao-entrada.json'), arquivo('producao-saida.json'));
    const producao = JSON.parse(readFileSync(arquivo('producao-saida.json'), 'utf8'));
    for (const c of notas) { const p = producao[c.id]; c.producao = p.aceito ? 'aceito' : resumir(422, p); }
    writeFileSync(arquivo('xsd-entrada.json'), JSON.stringify(this.xmls));
    this.py('validar', arquivo('xsd-entrada.json'), arquivo('xsd-saida.json'), this.o.xsdOficial ?? '');
    const xsd = JSON.parse(readFileSync(arquivo('xsd-saida.json'), 'utf8'));
    for (const c of this.casos) if (xsd[c.id]) c.xsd = xsd[c.id];
  }

  gravar() {
    const { saida, xsdOficial } = this.o;
    const texto = (v) => `${JSON.stringify(v, null, 1)}\n`;
    const grupos = Object.groupBy(this.casos, (c) => c.grupo);
    for (const [grupo, casos] of Object.entries(grupos)) {
      writeFileSync(path.join(saida, 'pedidos-e-respostas', `${grupo}.json`), texto(casos.map(({ id, corpo, status, resposta, dz23_viu }) => ({ id, pedido: corpo, status, resposta, ...(dz23_viu ? { dz23_viu } : {}) }))));
    }
    const tentativas = readFileSync(this.logRede, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const resultado = {
      commit: this.commit, openapi_sha256: this.openapi, rodado_em: new Date().toISOString(), leiaute_declarado: this.versao.leiautes.find((l) => l.modelo === 'nfe'),
      esquema_oficial: xsdOficial ? Object.fromEntries(['leiauteNFe_v4.00.xsd', 'DFeTiposBasicos_v1.00.xsd'].map((n) => [n, sha256(path.join(xsdOficial, n))])) : null,
      rede: { trava: this.trava, tentativas_do_emissor_durante_os_casos: tentativas, conexoes_do_processo: this.conexoes, pedido_de_homologacao: this.homologacao },
      producao_pela_rota: this.producaoPelaRota,
      pacotes: readFileSync(path.join(this.o.pasta, 'pacotes.txt'), 'utf8').split(/\r?\n/u),
      casos: this.casos.map((c) => semCampos(c, ['corpo', 'resposta', 'status'])),
    };
    writeFileSync(path.join(saida, 'resultado.json'), texto(resultado));
    const celula = (v) => String(v ?? '–').replaceAll('|', '/');
    const xsd = (c) => (c.xsd ? ['emissor', 'oficial'].filter((k) => c.xsd[k]).map((k) => `${k}: ${c.xsd[k]}`).join('; ') : '–');
    const linhas = this.casos.map((c) => `| ${[c.id, c.resultado, c.producao === undefined ? '–' : c.producao === c.resultado ? 'igual' : c.producao, xsd(c), c.norma, c.julgamento, c.fonte, c.pedido].map(celula).join(' | ')} |`);
    writeFileSync(path.join(saida, 'CASOS.md'), ['# Casos rodados no emissor local', '', `Commit \`${this.commit}\`. Gerado por \`open-notas-local.mjs\`. "Aceito" = passou nas regras, na assinatura e no simulador do emissor; não é autorização da SEFAZ.`, '',
      '| Caso | Resultado | Regras de produção | XSD | A norma manda | Julgamento | Fonte | Pedido |', '|---|---|---|---|---|---|---|---|', ...linhas, ''].join('\n'));
    return resultado;
  }

  async encerrar() {
    await this.desligar().catch(() => undefined);
    for (const c of this.contêineres) spawnSync('docker', ['rm', '-f', c]);
    if (!this.o.manter) rmSync(this.o.pasta, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

export function lerArgumentos(argv) {
  const o = { manter: false, commit: 'origin/main', nome: 'r27-a4', python: process.platform === 'win32' ? ['py', '-3.12'] : ['python3.12'] };
  const nomes = { '--emissor': 'emissor', '--commit': 'commit', '--pasta': 'pasta', '--saida': 'saida', '--nome': 'nome', '--xsd-oficial': 'xsdOficial' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--manter') { o.manter = true; continue; }
    const campo = nomes[argv[i]];
    if (!campo || argv[i + 1] === undefined) throw new Error(`Opção desconhecida ou sem valor: ${argv[i]}`);
    o[campo] = argv[i += 1];
  }
  for (const campo of ['emissor', 'pasta', 'saida']) if (!o[campo]) throw new Error(`Falta --${campo}. Veja README-open-notas-local.md.`);
  if (!/^[A-Za-z0-9][\w./-]*$/u.test(o.commit)) throw new Error('Commit inválido.');
  if (!/^[a-z0-9][a-z0-9_-]{2,40}$/u.test(o.nome)) throw new Error('Nome de contêiner inválido.');
  o.saida = path.resolve(o.saida);
  if (o.xsdOficial) o.xsdOficial = path.resolve(o.xsdOficial);
  o.pasta = conferirPasta(o.pasta, o.emissor);
  return o;
}

async function principal() {
  const opcoes = lerArgumentos(process.argv.slice(2));
  const prova = new Prova(opcoes);
  for (const p of ['xml', 'pedidos-e-respostas']) { rmSync(path.join(opcoes.saida, p), { recursive: true, force: true }); mkdirSync(path.join(opcoes.saida, p), { recursive: true }); }
  let interrompido = false;
  process.once('SIGINT', () => { interrompido = true; void prova.encerrar().finally(() => process.exit(130)); });
  try {
    prova.preparar();
    prova.subirBancos();
    await prova.prontoParaServir();
    await prova.rodarTudo();
    prova.conferirForaDoServidor();
    const r = prova.gravar();
    const conta = Object.groupBy(r.casos, (c) => c.julgamento);
    console.log(`${r.casos.length} casos no commit ${r.commit.slice(0, 8)}:`);
    for (const [julgamento, casos] of Object.entries(conta)) console.log(`  ${casos.length.toString().padStart(3)}  ${julgamento}`);
    console.log(`Tabela: ${path.join(opcoes.saida, 'CASOS.md')}`);
  } finally {
    if (!interrompido) await prova.encerrar();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  principal().catch((erro) => { console.error(erro instanceof Error ? erro.message : erro); process.exitCode = 1; });
}
