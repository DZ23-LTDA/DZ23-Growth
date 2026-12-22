/**
 * R27-B0: CT-e (57), CT-e OS (67), CT-e Simplificado (57, tpCTe 5) e MDF-e (58) → `CTeV2In`, `CTeOSV2In`, `CTeSimplificadoV2In` e
 * `MDFeV2In` do contrato publicado do `open_notas_br`: nomes por extenso e dinheiro, alíquota e quantidade em texto decimal. Os centavos
 * e o ppm do DZ23 viram texto aqui, de forma exata (`leitor.ts`); alíquota que não cabe nas casas do contrato é recusada.
 *
 * RNTRC do transportador: o emissor o quer no pedido. Vem do envelope (`rodo.RNTRC`, `infANTT.RNTRC`) ou do cadastro do estabelecimento
 * no DZ23 (`ctx.credential.registrations.rntrc`). Sem ele, o CT-e rodoviário e o MDF-e de prestador não saem.
 *
 * Não suportado no emissor (recusa clara): carregamento posterior do MDF-e (`indCarregaPosterior`). Sem lugar (aviso): complemento e
 * CEP do emitente do MDF-e, nome fantasia do tomador do Simplificado.
 */
import { municipioDe, nomeDoMunicipio, semVazio, serieDe, type Conferencia, type Json, type Leitor } from './leitor.js';

export interface RegistrosDoEmitente { rntrc?: string | undefined }

/** NT CT-e 2024.002 v1.05, rejeição 938: fora da produção, a razão social do tomador do Simplificado é este texto. */
const TOMADOR_EM_HOMOLOGACAO = 'CTE EMITIDO EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';

const RNTRC_AUSENTE = 'RNTRC do transportador não informado: cadastre-o em Configurações fiscais > Transportador (RNTRC). O emissor o exige no pedido';

function endereco(leitor: Leitor | undefined, dono: Leitor, tag: string, pais = false): Json | undefined {
  if (!leitor) {
    dono.problema(tag, 'endereço obrigatório no contrato do emissor');
    return undefined;
  }
  const codigo = leitor.exigir('cMun');
  if (pais && leitor.tem('cPais') && !/^\d{1,4}$/u.test(String(leitor.cru('cPais')))) leitor.problema('cPais', 'o emissor exige o código numérico do país no Banco Central');
  return semVazio({
    logradouro: leitor.exigir('xLgr'), numero: leitor.exigir('nro'), complemento: leitor.texto('xCpl'), bairro: leitor.exigir('xBairro'), municipio_ibge: codigo,
    municipio: municipioDe(leitor, codigo), uf: leitor.exigir('UF'), cep: leitor.texto('CEP'), ...(pais ? { codigo_pais: leitor.texto('cPais'), pais: leitor.texto('xPais') } : {}),
  });
}

function emitente(leitor: Leitor): Json {
  return semVazio({
    cnpj: leitor.exigir('CNPJ'), ie: leitor.exigir('IE', 'inscrição estadual do emitente obrigatória'), nome: leitor.exigir('xNome'), nome_fantasia: leitor.texto('xFant'),
    crt: leitor.exigir('CRT'), endereco: endereco(leitor.grupo('enderEmit'), leitor, 'enderEmit'), fone: leitor.texto('fone'),
  });
}

/** Remetente, expedidor, recebedor, destinatário ou tomador (o endereço muda de tag no leiaute). */
function pessoa(leitor: Leitor, tagEndereco: string): Json {
  return semVazio({
    cnpj: leitor.texto('CNPJ'), cpf: leitor.texto('CPF'), ie: leitor.texto('IE'), nome: leitor.exigir('xNome'), nome_fantasia: leitor.texto('xFant'), fone: leitor.texto('fone'),
    email: leitor.texto('email'), endereco: endereco(leitor.grupo(tagEndereco), leitor, tagEndereco, true),
  });
}

function icms(imp: Leitor): Json | undefined {
  const escolhido = imp.escolha('ICMS');
  if (!escolhido) {
    if (!imp.tem('ICMS')) imp.problema('ICMS', 'grupo do ICMS obrigatório');
    return undefined;
  }
  const { nome, grupo } = escolhido;
  const desonerado = grupo.tem('vICMSDeson_cents') ? { valor: grupo.dinheiro('vICMSDeson_cents'), codigo_beneficio: grupo.exigir('cBenef') } : undefined;
  const comum = (sufixo = '') => ({
    reducao_base: grupo.percentual(`pRedBC${sufixo}_ppm`, 2), base: grupo.exigirDinheiro(`vBC${sufixo}_cents`), aliquota: grupo.percentual(`pICMS${sufixo}_ppm`, 2),
    valor: grupo.exigirDinheiro(`vICMS${sufixo}_cents`), desoneracao: desonerado,
  });
  switch (nome) {
    case 'ICMS00':
    case 'ICMS20':
    case 'ICMS90':
      grupo.derivado('CST');
      return semVazio({ grupo: nome, ...comum(), credito: nome === 'ICMS90' ? grupo.dinheiro('vCred_cents') : undefined });
    case 'ICMSOutraUF':
      grupo.derivado('CST');
      return semVazio({ grupo: nome, ...comum('OutraUF') });
    case 'ICMS45':
      return semVazio({ grupo: nome, cst: grupo.exigir('CST'), desoneracao: desonerado });
    case 'ICMS60':
      grupo.derivado('CST');
      return semVazio({
        grupo: nome, base_st_retido: grupo.exigirDinheiro('vBCSTRet_cents'), valor_st_retido: grupo.exigirDinheiro('vICMSSTRet_cents'),
        aliquota_st_retido: grupo.percentual('pICMSSTRet_ppm', 2), credito: grupo.dinheiro('vCred_cents'), desoneracao: desonerado,
      });
    case 'ICMSSN':
      grupo.derivado('CST', 'indSN');
      return { grupo: nome };
    default:
      imp.problema(`ICMS.${nome}`, 'grupo de ICMS que o CT-e não tem');
      return undefined;
  }
}

function icmsUfFim(leitor: Leitor | undefined): Json | undefined {
  return leitor && semVazio({
    base: leitor.exigirDinheiro('vBCUFFim_cents'), percentual_fcp: leitor.percentual('pFCPUFFim_ppm', 2), aliquota_interna: leitor.percentual('pICMSUFFim_ppm', 2),
    aliquota_interestadual: leitor.percentual('pICMSInter_ppm', 2), valor_fcp: leitor.exigirDinheiro('vFCPUFFim_cents'), valor_uf_fim: leitor.exigirDinheiro('vICMSUFFim_cents'),
    valor_uf_inicio: leitor.exigirDinheiro('vICMSUFIni_cents'),
  });
}

function parcela(leitor: Leitor | undefined, dono: Leitor, tag: string, imposto: string): Json | undefined {
  if (!leitor) {
    dono.problema(tag, 'grupo obrigatório no IBS/CBS com valores');
    return undefined;
  }
  const diferido = leitor.grupo('gDif');
  const devolvido = leitor.grupo('gDevTrib');
  const reduzido = leitor.grupo('gRed');
  return semVazio({
    aliquota: leitor.percentual(`p${imposto}_ppm`, 4), valor: leitor.exigirDinheiro(`v${imposto}_cents`), percentual_diferimento: diferido?.percentual('pDif_ppm', 4),
    valor_diferimento: diferido?.dinheiro('vDif_cents'), percentual_devolvido: devolvido?.percentual('pDevTrib_ppm', 4), valor_devolvido: devolvido?.dinheiro('vDevTrib_cents'),
    percentual_reducao: reduzido?.percentual('pRedAliq_ppm', 4), aliquota_efetiva: reduzido?.percentual('pAliqEfet_ppm', 4),
  });
}

function ibsCbs(leitor: Leitor | undefined): Json | undefined {
  if (!leitor) return undefined;
  const valores = leitor.grupo('gIBSCBS');
  const uf = valores?.grupo('gIBSUF');
  const municipio = valores?.grupo('gIBSMun');
  const cbs = valores?.grupo('gCBS');
  const somaIbs = () => {
    const partes = [uf?.inteiro('vIBSUF_cents'), municipio?.inteiro('vIBSMun_cents')];
    const total = valores!.inteiro('vIBS_cents');
    const soma = (partes[0] ?? 0) + (partes[1] ?? 0);
    if (total !== undefined && total !== soma) valores!.problema('vIBS_cents', 'o IBS total difere da soma do estadual com o municipal');
    return soma;
  };
  const simples = leitor.grupo('gTribSN');
  const ibsSn = simples?.grupo('gIBSSN');
  const cbsSn = simples?.grupo('gCBSSN');
  return semVazio({
    cst: leitor.exigir('CST'), c_class_trib: leitor.exigir('cClassTrib'), doacao: leitor.texto('indDoacao') === '1' ? true : undefined,
    valores: valores && semVazio({
      base: valores.exigirDinheiro('vBC_cents'), ibs_uf: parcela(uf, valores, 'gIBSUF', 'IBSUF'), ibs_mun: parcela(municipio, valores, 'gIBSMun', 'IBSMun'),
      valor_ibs: centavos(somaIbs()), cbs: parcela(cbs, valores, 'gCBS', 'CBS'),
    }),
    simples_nacional: simples && semVazio({
      aliquota_ibs: ibsSn?.percentual('pIBSSN_ppm', 4), valor_ibs: ibsSn?.dinheiro('vIBSSN_cents'), aliquota_cbs: cbsSn?.percentual('pCBSSN_ppm', 4), valor_cbs: cbsSn?.dinheiro('vCBSSN_cents'),
    }),
  });
}

const centavos = (valor: number): string => `${Math.trunc(valor / 100)}.${String(valor % 100).padStart(2, '0')}`;

function componentes(prestacao: Leitor): Json[] | undefined {
  const lista = prestacao.lista('Comp').map((item) => semVazio({ nome: item.textoAte('xNome', 15), valor: item.exigirDinheiro('vComp_cents') }));
  return lista.length > 0 ? lista : undefined;
}

/** `tpMed` do CT-e Simplificado é código (XSD `TCTeSimp`); no CT-e normal é texto livre. */
const TP_MED: Readonly<Record<string, string>> = Object.freeze({
  'PESO CUBADO': '04', 'PESO BASE DE CALCULO': '05', 'PESO BASE DO CALCULO DO FRETE': '05', CAIXAS: '07', PALETES: '08', SACAS: '09', CONTAINERS: '10', ROLOS: '11', BOMBONAS: '12', LATAS: '13',
  LITRAGEM: '14',
});

function tipoDaMedida(quantidade: Leitor): string | undefined {
  const texto = quantidade.exigir('tpMed');
  if (texto === undefined || /^(0\d|1[0-5]|99)$/u.test(texto)) return texto;
  const codigo = TP_MED[texto.normalize('NFD').replace(/\p{M}/gu, '').trim().toUpperCase()];
  if (codigo) return codigo;
  // "PESO BRUTO" pode ser o da nota (02) ou o aferido (03): o DZ23 não escolhe pela pessoa.
  quantidade.conferencia.aviso(`${quantidade.caminho}.tpMed`, `a medida "${texto}" vai como "99 - Outros": o CT-e Simplificado só aceita os códigos da tabela oficial`);
  return '99';
}

function carga(leitor: Leitor | undefined, dono: Leitor, simplificado: boolean): Json | undefined {
  if (!leitor) {
    dono.problema('infCarga', 'carga obrigatória');
    return undefined;
  }
  return semVazio({
    valor: leitor.dinheiro('vCarga_cents'), produto_predominante: leitor.textoAte('proPred', 60), outras_caracteristicas: leitor.textoAte('xOutCat', 30),
    quantidades: leitor.lista('infQ').map((item) => ({ unidade: item.exigir('cUnid'), tipo_medida: simplificado ? tipoDaMedida(item) : item.textoAte('tpMed', 20), quantidade: item.exigir('qCarga_dec') })),
    valor_averbacao: leitor.dinheiro('vCargaAverb_cents'),
  });
}

function rntrcDoRodoviario(modal: Leitor | undefined, dono: Leitor, registros: RegistrosDoEmitente): string | undefined {
  modal?.derivado('versaoModal');
  const rntrc = modal?.grupo('rodo')?.texto('RNTRC') ?? registros.rntrc;
  if (!rntrc) dono.problema('infModal.rodo.RNTRC', RNTRC_AUSENTE);
  return rntrc;
}

/** Campos do `ide` comuns aos três; o que o emissor fixa é conferido, nunca trocado calado. */
function comum(ide: Leitor, emit: Json, dhEmi: string): Json {
  const ender = (emit.endereco ?? {}) as Json;
  ide.fixo('tpEmis', '1', 'o emissor só recebe emissão normal por aqui');
  ide.fixo('cMunEnv', String(ender.municipio_ibge ?? ''), 'o emissor usa o município do emitente como local de envio');
  ide.fixo('UFEnv', String(ender.uf ?? ''), 'o emissor usa a UF do emitente como local de envio');
  ide.derivado('cUF', 'mod', 'procEmi', 'verProc');
  return semVazio({
    serie: serieDe(ide), cfop: ide.exigir('CFOP'), natureza_operacao: ide.textoAte('natOp', 60), data_emissao: dhEmi, formato_impressao: ide.texto('tpImp') ?? '1', tipo_servico: ide.exigir('tpServ'),
    emitente: emit,
  });
}

function local(ide: Leitor, ponta: 'Ini' | 'Fim'): Json {
  const codigo = ide.exigir(`cMun${ponta}`);
  return { municipio_ibge: codigo, municipio: municipioDe(ide, codigo, `xMun${ponta}`, `cMun${ponta}`), uf: ide.exigir(`UF${ponta}`) };
}

function tributos(imp: Leitor | undefined, dono: Leitor): Json {
  if (!imp) {
    dono.problema('imp', 'grupo de impostos obrigatório');
    return {};
  }
  return semVazio({
    icms: icms(imp), icms_uf_fim: icmsUfFim(imp.grupo('ICMSUFFim')), ibscbs: ibsCbs(imp.grupo('IBSCBS')), valor_total_tributos: imp.dinheiro('vTotTrib_cents'),
    valor_total_dfe: imp.dinheiro('vTotDFe_cents'), informacoes_fisco: imp.textoAte('infAdFisco', 2_000),
  });
}

function prestacao(leitor: Leitor | undefined, dono: Leitor): Json {
  if (!leitor) {
    dono.problema('vPrest', 'valores da prestação obrigatórios');
    return {};
  }
  return semVazio({ valor_total: leitor.exigirDinheiro('vTPrest_cents'), valor_receber: leitor.exigirDinheiro('vRec_cents'), componentes: componentes(leitor) });
}

const PAPEIS = [['rem', 'remetente', 'enderReme'], ['exped', 'expedidor', 'enderExped'], ['receb', 'recebedor', 'enderReceb'], ['dest', 'destinatario', 'enderDest']] as const;

export function cteParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, registros: RegistrosDoEmitente, conferencia: Conferencia): Json {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  const corpoEmitente = emitente(emit);
  const tomaOutro = ide.grupo('toma4');
  tomaOutro?.derivado('toma');
  const papel = tomaOutro ? '4' : ide.grupo('toma3')?.exigir('toma');
  if (!papel) ide.problema('toma3', 'tomador do serviço obrigatório');
  const normal = documento.grupo('infCTeNorm') ?? conferencia.abrir({}, 'documento.infCTeNorm');
  const chaves = normal.grupo('infDoc')?.lista('infNFe').map((item) => item.exigir('chave'));
  const papeis = Object.fromEntries(PAPEIS.flatMap(([tag, nome, ender]) => {
    const leitor = documento.grupo(tag);
    return leitor ? [[nome, pessoa(leitor, ender)]] : [];
  }));
  return semVazio({
    ...comum(ide, corpoEmitente, dhEmi), tipo_cte: ide.exigir('tpCTe'), modal: ide.exigir('modal'), inicio: local(ide, 'Ini'), fim: local(ide, 'Fim'), retira: ide.exigir('retira'),
    detalhe_retira: ide.textoAte('xDetRetira', 160), ind_ie_tomador: ide.exigir('indIEToma', 'indicador da inscrição estadual do tomador obrigatório'), papel_tomador: papel,
    ...papeis,
    tomador: tomaOutro && pessoa(tomaOutro, 'enderToma'), ...prestacao(documento.grupo('vPrest'), documento), ...tributos(documento.grupo('imp'), documento),
    carga: carga(normal.grupo('infCarga'), normal, false), rntrc: rntrcDoRodoviario(normal.grupo('infModal'), documento, registros), chaves_documentos: chaves,
  });
}

export function cteOsParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, conferencia: Conferencia): Json {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  const corpoEmitente = emitente(emit);
  const toma = documento.grupo('toma');
  const normal = documento.grupo('infCTeNorm') ?? conferencia.abrir({}, 'documento.infCTeNorm');
  const modal = normal.grupo('infModal');
  modal?.derivado('versaoModal');
  const rodo = modal?.grupo('rodoOS');
  const fretamento = rodo?.grupo('infFretamento');
  const registro = rodo && semVazio({
    taf: rodo.texto('TAF'), nro_reg_estadual: rodo.texto('NroRegEstadual'),
    fretamento: fretamento && semVazio({ tipo: fretamento.exigir('tpFretamento'), dh_viagem: fretamento.texto('dhViagem') }),
  });
  if (ide.cru('tpServ') === '6' && !fretamento) normal.problema('infModal.rodoOS.infFretamento', 'o transporte de pessoas exige o tipo de fretamento (eventual ou contínuo), e o DZ23 ainda não o pergunta');
  if (['6', '8'].includes(String(ide.cru('tpServ'))) && !registro?.taf && !registro?.nro_reg_estadual) {
    normal.problema('infModal.rodoOS.TAF', 'o transporte de pessoas e de bagagem exige o TAF ou o registro estadual do transportador, e o DZ23 ainda não guarda esse número');
  }
  ide.fixo('tpCTe', '0', 'o emissor só recebe o CT-e OS normal');
  ide.fixo('modal', '01', 'o CT-e OS do emissor é só rodoviário');
  const servico = normal.grupo('infServico');
  return semVazio({
    ...comum(ide, corpoEmitente, dhEmi), ind_ie_tomador: ide.exigir('indIEToma', 'indicador da inscrição estadual do tomador obrigatório'),
    inicio: ide.tem('cMunIni') ? local(ide, 'Ini') : undefined, fim: ide.tem('cMunFim') ? local(ide, 'Fim') : undefined, tomador: toma && pessoa(toma, 'enderToma'),
    ...prestacao(documento.grupo('vPrest'), documento), ...tributos(documento.grupo('imp'), documento), descricao_servico: servico?.textoAte('xDescServ', 30),
    quantidade: servico?.grupo('infQ')?.texto('qCarga_dec'), modal: registro && Object.keys(registro).length > 0 ? registro : undefined,
  });
}

export function cteSimplificadoParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, registros: RegistrosDoEmitente, conferencia: Conferencia, producao: boolean): Json {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  const corpoEmitente = emitente(emit);
  const toma = documento.grupo('toma') ?? conferencia.abrir({}, 'documento.toma');
  toma.semLugar('xFant', 'o CT-e Simplificado do emissor não tem campo para o nome fantasia do tomador');
  const tomador = pessoa(toma, 'enderToma');
  if (!producao) {
    tomador.nome = TOMADOR_EM_HOMOLOGACAO;
    toma.semLugar('xNome', 'fora da produção, a SEFAZ exige o texto de homologação no lugar da razão social do tomador');
  }
  const municipio = (det: Leitor, tag: string) => {
    const codigo = det.exigir(tag);
    const nome = codigo === undefined ? undefined : nomeDoMunicipio(codigo);
    if (codigo !== undefined && nome === undefined) det.problema(tag, `município ${codigo} fora da tabela do IBGE: o emissor exige o nome do município`);
    return { municipio_ibge: codigo, municipio: nome };
  };
  const total = documento.grupo('total');
  if (!total) documento.problema('total', 'totais obrigatórios');
  // O emissor soma o IBS/CBS das entregas (NT CT-e 2026.004 §8); o DZ23 já conferiu a mesma soma.
  total?.derivado('IBSCBSTot');
  ide.derivado('cMunIni', 'cMunFim');
  return semVazio({
    ...comum(ide, corpoEmitente, dhEmi), tipo_cte: ide.exigir('tpCTe'), modal: ide.exigir('modal'), uf_inicio: ide.exigir('UFIni'), uf_fim: ide.exigir('UFFim'), retira: ide.texto('retira') ?? '1',
    papel_tomador: toma.exigir('toma'), ind_ie_tomador: toma.exigir('indIEToma', 'indicador da inscrição estadual do tomador obrigatório'), tomador,
    carga: carga(documento.grupo('infCarga'), documento, true),
    entregas: documento.lista('det').map((det) => semVazio({
      inicio: municipio(det, 'cMunIni'), fim: municipio(det, 'cMunFim'), valor: det.exigirDinheiro('vPrest_cents'), valor_receber: det.exigirDinheiro('vRec_cents'), componentes: componentes(det),
      ibscbs: ibsCbs(det.grupo('IBSCBS')), documentos_nfe: det.lista('infNFe').map((nota) => ({ chave: nota.exigir('chNFe') })),
    })),
    valor_total: total?.exigirDinheiro('vTPrest_cents'), valor_receber: total?.exigirDinheiro('vTRec_cents'), ...tributos(documento.grupo('imp'), documento),
    ...semVazio({ valor_total_dfe: total?.dinheiro('vTotDFe_cents') }), rntrc: rntrcDoRodoviario(documento.grupo('infModal'), documento, registros),
  });
}

/* --------------------------------------------------------------------------------------------- MDF-e */

function proprietario(leitor: Leitor | undefined): Json | undefined {
  return leitor && semVazio({
    cpf: leitor.texto('CPF'), cnpj: leitor.texto('CNPJ'), rntrc: leitor.exigir('RNTRC'), nome: leitor.exigir('xNome'), ie: leitor.texto('IE'), uf: leitor.texto('UF'), tipo: leitor.exigir('tpProp'),
  });
}

function veiculo(leitor: Leitor): Json {
  return semVazio({
    codigo_interno: leitor.texto('cInt'), placa: leitor.exigir('placa'), renavam: leitor.texto('RENAVAM'), tara: leitor.inteiro('tara'), capacidade_kg: leitor.inteiro('capKG'),
    capacidade_m3: leitor.inteiro('capM3'), proprietario: proprietario(leitor.grupo('prop')), tipo_carroceria: leitor.exigir('tpCar'), uf: leitor.texto('UF'),
  });
}

/** `cUnid` 01 (kg) ou 02 (tonelada): o emissor só recebe quilo. 1 t = 1.000 kg, exato no texto decimal. */
function pesoEmQuilos(tot: Leitor): string | undefined {
  const unidade = tot.exigir('cUnid');
  const quantidade = tot.exigir('qCarga_dec');
  if (unidade !== '02' || quantidade === undefined) return quantidade;
  const [inteiro = '0', decimais = ''] = quantidade.split('.');
  const digitos = `${inteiro}${decimais.padEnd(4, '0').slice(0, 4)}`.replace(/^0+(?=\d{2})/u, '');
  tot.conferencia.aviso(`${tot.caminho}.cUnid`, 'o emissor só recebe o peso em quilos: as toneladas foram convertidas (1 t = 1.000 kg)');
  return digitos.length <= 1 ? `0.${digitos.padStart(1, '0')}` : `${digitos.slice(0, -1)}.${digitos.slice(-1)}`;
}

export function mdfeParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, registros: RegistrosDoEmitente, conferencia: Conferencia): Json {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  const ender = emit.grupo('enderEmit') ?? conferencia.abrir({}, 'emitente.enderEmit');
  const municipio = ender.exigir('cMun');
  ender.semLugar('xCpl', 'o emissor não tem campo para o complemento do endereço do emitente no MDF-e');
  ender.semLugar('CEP', 'o emissor não tem campo para o CEP do emitente no MDF-e');
  ide.fixo('modal', '1', 'o MDF-e do emissor é só rodoviário');
  ide.derivado('cUF', 'mod', 'tpEmis', 'procEmi', 'verProc');
  if (ide.cru('indCarregaPosterior') !== undefined) ide.problema('indCarregaPosterior', 'o emissor open_notas_br ainda não faz o MDF-e com carregamento posterior');
  const tipoEmitente = ide.exigir('tpEmit');

  const modal = documento.grupo('infModal');
  modal?.derivado('versaoModal');
  const rodo = modal?.grupo('rodo') ?? conferencia.abrir({}, 'documento.infModal.rodo');
  const antt = rodo.grupo('infANTT');
  const contratantes = antt?.lista('infContratante').map((item) => semVazio({ nome: item.texto('xNome'), cpf: item.texto('CPF'), cnpj: item.texto('CNPJ') })) ?? [];
  const rntrc = antt?.texto('RNTRC') ?? (tipoEmitente === '2' ? undefined : registros.rntrc);
  if (tipoEmitente !== '2' && !rntrc) rodo.problema('infANTT.RNTRC', RNTRC_AUSENTE);
  const tracao = rodo.grupo('veicTracao') ?? conferencia.abrir({}, 'documento.infModal.rodo.veicTracao');
  const condutores = tracao.lista('condutor').map((item) => ({ nome: item.exigir('xNome'), cpf: item.exigir('CPF') }));

  const descargas = documento.grupo('infDoc')?.lista('infMunDescarga').map((item) => {
    const codigo = item.exigir('cMunDescarga');
    return semVazio({
      codigo_ibge: codigo, nome: municipioDe(item, codigo, 'xMunDescarga', 'cMunDescarga'), chaves_cte: item.lista('infCTe').map((cte) => cte.exigir('chCTe')),
      chaves_nfe: item.lista('infNFe').map((nfe) => nfe.exigir('chNFe')),
    });
  });
  const tot = documento.grupo('tot') ?? conferencia.abrir({}, 'documento.tot');
  tot.derivado('qCTe', 'qNFe');
  const predominante = documento.grupo('prodPred');
  return semVazio({
    serie: serieDe(ide), data_emissao: dhEmi, tipo_emitente: tipoEmitente, tipo_transportador: ide.texto('tpTransp'), uf_inicio: ide.exigir('UFIni'), uf_fim: ide.exigir('UFFim'),
    emitente: semVazio({
      cnpj: emit.exigir('CNPJ'), nome: emit.exigir('xNome'), ie: emit.exigir('IE', 'inscrição estadual do emitente obrigatória'), municipio_ibge: municipio, municipio: municipioDe(ender, municipio),
      uf: ender.exigir('UF'), logradouro: ender.exigir('xLgr'), numero: ender.exigir('nro'), bairro: ender.exigir('xBairro'),
    }),
    municipios_carregamento: ide.lista('infMunCarrega').map((item) => {
      const codigo = item.exigir('cMunCarrega');
      return { codigo_ibge: codigo, nome: municipioDe(item, codigo, 'xMunCarrega', 'cMunCarrega') };
    }),
    ufs_percurso: ide.lista('infPercurso').map((item) => item.exigir('UFPer')), descargas, valor_carga: tot.exigirDinheiro('vCarga_cents'), peso: pesoEmQuilos(tot),
    modal_rodoviario: semVazio({
      antt: rntrc || contratantes.length > 0 ? semVazio({ rntrc, contratantes: contratantes.length > 0 ? contratantes : undefined }) : undefined,
      veiculo_tracao: { ...veiculo(tracao), condutores, tipo_rodado: tracao.exigir('tpRod') }, reboques: rodo.lista('veicReboque').map(veiculo),
    }),
    seguros: documento.lista('seg').map((item) => {
      const responsavel = item.grupo('infResp');
      const seguradora = item.grupo('infSeg');
      return semVazio({
        responsavel: responsavel?.exigir('respSeg'), cnpj_responsavel: responsavel?.texto('CNPJ'), cpf_responsavel: responsavel?.texto('CPF'),
        seguradora: seguradora && semVazio({ nome: seguradora.exigir('xSeg'), cnpj: seguradora.texto('CNPJ') }), apolice: item.textoAte('nApol', 20), averbacoes: item.cru('nAver'),
      });
    }),
    produto_predominante: predominante && semVazio({ tipo_carga: predominante.exigir('tpCarga'), descricao: predominante.textoAte('xProd', 120), gtin: predominante.texto('cEAN'), ncm: predominante.texto('NCM') }),
  });
}
