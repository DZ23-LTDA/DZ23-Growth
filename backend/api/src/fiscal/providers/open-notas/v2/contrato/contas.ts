/**
 * R27-B0: NFCom (62), NFGas (76) e DC-e (99) → `PedidoNFComV2In`, `PedidoNFGasV2In` e `PedidoDCeV2In` do contrato publicado do
 * `open_notas_br`. Aqui o contrato usa as tags do leiaute, com diferenças: série fora do `ide`; sem número do item, código da UF e
 * versão (são do emissor); valor unitário em decimal na NFGas e na DC-e; total do IBS/CBS da NFGas no mesmo nível; na NFCom, sem
 * retenções e sem diferimento ou devolução no total (só passam zerados, e zerado não vai).
 */
import { centsToDecimalString } from '../../../../../../../shared/src/fiscal-math.js';
import { municipioDe, semVazio, serieDe, type Conferencia, type Json, type Leitor } from './leitor.js';

function endereco(leitor: Leitor | undefined, dono: Leitor, tag: string): Json | undefined {
  if (!leitor) {
    dono.problema(tag, 'endereço obrigatório no contrato do emissor');
    return undefined;
  }
  const codigo = leitor.exigir('cMun');
  return semVazio({
    xLgr: leitor.exigir('xLgr'), nro: leitor.exigir('nro'), xCpl: leitor.textoAte('xCpl', 60), xBairro: leitor.exigir('xBairro'), cMun: codigo, xMun: municipioDe(leitor, codigo),
    CEP: leitor.exigir('CEP', 'CEP obrigatório no contrato do emissor'), UF: leitor.exigir('UF'), ...telefone(leitor),
  });
}

/** O contrato aceita telefone de 7 a 12 dígitos; fora disso a nota sai sem ele, com aviso. */
function telefone(leitor: Leitor): Json {
  const fone = leitor.texto('fone');
  if (fone === undefined || /^\d{7,12}$/u.test(fone)) return { fone };
  leitor.semLugar('fone', 'o emissor só aceita telefone de 7 a 12 dígitos');
  return {};
}

/** Grupo que o contrato não tem e que só pode vir zerado (o zero não vai). */
function soZerado(dono: Leitor, tag: string, explicacao: string): void {
  const zeros = (valor: unknown): boolean => (typeof valor === 'object' && valor !== null ? Object.values(valor).every(zeros) : valor === 0 || valor === undefined || valor === null);
  if (!zeros(dono.cru(tag))) dono.problema(tag, explicacao);
}

function numerado(det: Leitor, indice: number): void {
  const recebido = det.cru('nItem');
  if (recebido !== undefined && Number(recebido) !== indice + 1) det.problema('nItem', 'o emissor numera os itens na ordem em que chegam');
}

/** `ide` da NFCom e da NFGas: o que o emissor preenche sai; o resto passa com o mesmo nome. */
function identificacao(documento: Leitor, conferencia: Conferencia): { ide: Leitor; serie: number } {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  ide.derivado('cUF', 'verProc', 'tpEmis', 'procEmi');
  return { ide, serie: serieDe(ide) };
}

function destinatario(documento: Leitor, extras: readonly string[]): Json | undefined {
  const dest = documento.grupo('dest');
  if (!dest) {
    documento.problema('dest', 'destinatário obrigatório');
    return undefined;
  }
  return { ...dest.copiar('xNome', 'CNPJ', 'CPF', 'idOutros', 'IE', 'IM', ...extras), enderDest: endereco(dest.grupo('enderDest'), dest, 'enderDest') };
}

/** Parcela do total do IBS/CBS (`gIBSUF`, `gIBSMun`, `gCBS`): valor, diferimento e devolução. */
function parcelaTotal(leitor: Leitor | undefined, valor: string): { valor: number; vDif: number; vDevTrib: number } {
  return { valor: leitor?.inteiro(valor) ?? 0, vDif: leitor?.inteiro('vDif_cents') ?? 0, vDevTrib: leitor?.inteiro('vDevTrib_cents') ?? 0 };
}

function totalIbsCbs(total: Leitor) {
  const leitor = total.grupo('IBSCBSTot');
  if (!leitor) return undefined;
  const ibs = leitor.grupo('gIBS');
  return {
    leitor, base: leitor.inteiro('vBCIBSCBS_cents'), uf: parcelaTotal(ibs?.grupo('gIBSUF'), 'vIBSUF_cents'), mun: parcelaTotal(ibs?.grupo('gIBSMun'), 'vIBSMun_cents'),
    cbs: parcelaTotal(leitor.grupo('gCBS'), 'vCBS_cents'), ibs: ibs?.inteiro('vIBS_cents'),
  };
}

export function nfcomParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, conferencia: Conferencia): Json {
  const { ide, serie } = identificacao(documento, conferencia);
  const total = documento.grupo('total') ?? conferencia.abrir({}, 'documento.total');
  soZerado(total, 'vRetTribTot', 'o emissor não tem campo para tributo retido na NFCom');
  const reforma = totalIbsCbs(total);
  if (reforma && [reforma.uf, reforma.mun, reforma.cbs].some((parcela) => parcela.vDif !== 0 || parcela.vDevTrib !== 0)) reforma.leitor.problema('gIBS', 'o emissor não tem diferimento nem devolução do IBS/CBS no total da NFCom');
  return {
    dhEmi, serie, emitente: { ...emit.copiar('CNPJ', 'IE', 'CRT', 'xNome', 'xFant'), enderEmit: endereco(emit.grupo('enderEmit'), emit, 'enderEmit') },
    documento: semVazio({
      ide: ide.copiar('mod', 'cMunFG', 'finNFCom', 'tpFat', 'indPrePago', 'indCessaoMeiosRede'), dest: destinatario(documento, ['indIEDest']), ...documento.copiar('assinante', 'gSub', 'gFat', 'infAdic'),
      det: documento.lista('det').map((det, indice) => {
        numerado(det, indice);
        return det.copiar('chNFComAnt', 'nItemAnt', 'prod', 'imposto', 'infAdProd');
      }),
      total: semVazio({
        ...total.copiar('vProd_cents', 'ICMSTot', 'vCOFINS_cents', 'vPIS_cents', 'vFUNTTEL_cents', 'vFUST_cents', 'vDesc_cents', 'vOutro_cents', 'vNF_cents', 'vTotDFe_cents'),
        IBSCBSTot: reforma && {
          vBCIBSCBS_cents: reforma.base, gIBS: { gIBSUF: { vIBSUF_cents: reforma.uf.valor }, gIBSMun: { vIBSMun_cents: reforma.mun.valor }, vIBS_cents: reforma.ibs }, gCBS: { vCBS_cents: reforma.cbs.valor },
        },
      }),
    }),
  };
}

/** Agência e histórico de consumo da NFGas: o valor da conta anterior é centavo no DZ23 e texto decimal no contrato. */
function agencia(documento: Leitor): Json | undefined {
  const grupo = documento.grupo('gAgencia');
  if (!grupo) return undefined;
  return semVazio({
    ...grupo.copiar('nomeAgenciaAtend', 'enderAgenciaAtend', 'sitioAgenciaAtend', 'infAdReg'),
    gHistCons: grupo.lista('gHistCons').map((historico) => semVazio({
      ...historico.copiar('xHistorico', 'medMensal_dec'),
      gCons: historico.lista('gCons').map((mes) => semVazio({ ...mes.copiar('CompetFat', 'uMed', 'qtdDias', 'consumo_dec', 'medDiaria_dec'), vFat_dec: mes.exigirDinheiro('vFat_cents') })),
    })),
  });
}

export function nfgasParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, conferencia: Conferencia): Json {
  const { ide, serie } = identificacao(documento, conferencia);
  const total = documento.grupo('total') ?? conferencia.abrir({}, 'documento.total');
  const reforma = totalIbsCbs(total);
  if (!reforma) total.problema('IBSCBSTot', 'total do IBS/CBS obrigatório na NFGas');
  const ajuste = ({ vDif, vDevTrib }: { vDif: number; vDevTrib: number }) => ({ vDif_cents: vDif, vDevTrib_cents: vDevTrib });
  const instalacao = documento.cru('instalacao') as Json | undefined;
  // latGPS e longGPS são exigidos pelo contrato e o DZ23 não os guarda na unidade consumidora.
  if (instalacao) for (const tag of ['latGPS', 'longGPS']) if (!instalacao[tag]) documento.problema(`instalacao.${tag}`, 'coordenada da unidade consumidora obrigatória no contrato do emissor (o DZ23 ainda não a guarda)');
  const fatura = documento.cru('gFat') as Json | undefined;
  if (fatura && !fatura.codDebAuto && !(fatura.codBanco && fatura.codAgencia)) documento.problema('gFat.codBanco', 'o emissor exige o débito automático ou o banco e a agência da fatura (o DZ23 ainda não os guarda)');
  if (['1', '2'].includes(String(ide.cru('tpFat'))) && !documento.tem('gAgencia')) documento.problema('gAgencia', 'o emissor exige o histórico de consumo e a agência de atendimento (o DZ23 ainda não os manda)');
  return {
    dhEmi, serie, emitente: { ...emit.copiar('CNPJ', 'IE', 'xNome', 'xFant'), enderEmit: endereco(emit.grupo('enderEmit'), emit, 'enderEmit') },
    documento: semVazio({
      ide: ide.copiar('mod', 'cMunFG', 'finNFGas', 'tpFat'), dest: destinatario(documento, ['cNIS', 'NB', 'xNomeAdicional']), instalacao, ...documento.copiar('gSub', 'gVolContrat', 'gMed', 'gFat', 'infAdic'), gAgencia: agencia(documento),
      det: documento.lista('det').map((det, indice) => {
        numerado(det, indice);
        const prod = det.grupo('prod');
        const centavos = prod?.inteiro('vItem_cents');
        return semVazio({
          ...det.copiar('chNFGasAnt', 'nItemAnt', 'gTarif', 'imposto', 'infAdProd'),
          prod: prod && semVazio({
            ...prod.copiar('indOrigemQtd', 'gMedicao', 'cProd', 'xProd', 'cClass', 'CFOP', 'uMed', 'qFaturada_dec', 'fatorPCS_dec', 'fatorPTZ_dec', 'fatorP_dec', 'fatorT_dec', 'vProd_cents', 'indDevolucao'),
            vItem_dec: prod.texto('vItem_dec') ?? (centavos === undefined ? undefined : centsToDecimalString(centavos)),
          }),
        });
      }),
      total: semVazio({
        ...total.copiar('vProd_cents', 'ICMSTot', 'vRetTribTot', 'vCOFINS_cents', 'vPIS_cents', 'vTxReg_cents', 'vNF_cents', 'vTotDFe_cents'),
        IBSCBSTot: reforma && {
          vBCIBSCBS_cents: reforma.base, vIBSUF_cents: reforma.uf.valor, vIBSMun_cents: reforma.mun.valor, vIBS_cents: reforma.ibs, vCBS_cents: reforma.cbs.valor, gIBSUF: ajuste(reforma.uf),
          gIBSMun: ajuste(reforma.mun), gCBS: ajuste(reforma.cbs),
        },
      }),
    }),
  };
}

/* ---------------------------------------------------------------------------------------------- DC-e */

const PAPEL_DA_DCE = [['Marketplace', 'marketplace'], ['Transportadora', 'transportadora'], ['EmpEmisProp', 'emissao_propria']] as const;

export function dceParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, conferencia: Conferencia): Json {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  ide.derivado('cUF', 'tpEmit', 'mod', 'tpEmis', 'verProc');
  const papeis = PAPEL_DA_DCE.filter(([tag]) => documento.tem(tag));
  if (papeis.length !== 1) documento.problema('EmpEmisProp', 'a DC-e precisa de um papel de quem assina (marketplace, transportadora ou emissão própria)');
  const papel = papeis[0] && documento.grupo(papeis[0][0]);
  // O emitente do envelope é quem assina: o mesmo CNPJ e nome do grupo do papel.
  emit.derivado('xNome');
  if (papel && emit.texto('CNPJ') !== papel.texto('CNPJ')) emit.problema('CNPJ', 'quem assina a DC-e difere do grupo do papel');

  const remetente = documento.grupo('emit') ?? conferencia.abrir({}, 'documento.emit');
  const origem = remetente.grupo('enderEmit');
  origem?.fixo('cPais', '1058', 'o emissor só aceita remetente no Brasil');
  origem?.derivado('xPais');
  const dest = documento.grupo('dest') ?? conferencia.abrir({}, 'documento.dest');
  const destino = dest.grupo('enderDest');
  // Textos legais fixos (ZA02 e ZA03): o emissor escreve os mesmos do esquema.
  documento.derivado('infDec');
  const adicionais = documento.grupo('infAdic');
  return {
    dhEmi, serie: serieDe(ide), emissor: semVazio({ tipo: papeis[0]?.[1], ...papel?.copiar('CNPJ', 'xNome', 'Site') }),
    documento: semVazio({
      // Remetente contribuinte do ICMS é barrado antes pelo DZ23 (regra C02-30, rejeição 812): aqui ele nunca é contribuinte.
      emit: { ...remetente.copiar('CNPJ', 'CPF', 'idOutros', 'xNome'), enderEmit: endereco(origem, remetente, 'enderEmit'), condicao: 'nao_contribuinte' },
      dest: {
        ...dest.copiar('CNPJ', 'CPF', 'idOutros', 'xNome'),
        enderDest: semVazio({ ...endereco(destino, dest, 'enderDest'), ...destino?.copiar('cPais', 'xPais'), email: dest.texto('email') }),
      },
      det: documento.lista('det').map((det, indice) => {
        numerado(det, indice);
        const prod = det.grupo('prod');
        const centavos = prod?.inteiro('vUnCom_cents');
        return semVazio({
          prod: prod && semVazio({
            xProd: prod.textoAte('xProd', 120), NCM: prod.exigir('NCM', 'NCM do produto obrigatório no contrato do emissor (2 ou 8 dígitos)'), qCom_dec: prod.exigir('qCom_dec'),
            vUnCom_dec: prod.texto('vUnCom_dec') ?? (centavos === undefined ? undefined : centsToDecimalString(centavos)), vProd_cents: prod.inteiro('vProd_cents'),
          }),
          infAdProd: det.texto('infAdProd'),
        });
      }),
      ...documento.copiar('total', 'transp'), infAdic: adicionais && { infCpl: adicionais.textoAte('infCpl', 5_000) },
    }),
  };
}
