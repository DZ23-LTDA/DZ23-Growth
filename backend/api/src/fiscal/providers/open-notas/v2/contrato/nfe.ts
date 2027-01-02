/**
 * R27-B0: NF-e (55) e NFC-e (65) → `PedidoV2NumeradoIn` do contrato publicado do `open_notas_br`: emitente e destinatário por extenso,
 * `itens[]` com o produto e os tributos no mesmo nível (sem `ICMSxx`, `PISAliq`, `IPITrib`), `total` sem `ICMSTot`. Os valores vão em
 * centavos e ppm, como o contrato pede nestes modelos.
 *
 * Sem lugar no contrato (viram aviso): inscrição municipal, complemento do endereço, nome fantasia e código de barras. Fixados pelo
 * emissor (conferidos aqui): município do fato gerador = o do emitente, unidade tributável = a comercial, emissão normal.
 * Total zerado que nenhum item soma é recusado pelo emissor (ONB-R27-13): não vai.
 */
import { municipioDe, semVazio, serieDe, type Conferencia, type Json, type Leitor } from './leitor.js';

const SEM_GTIN = 'SEM GTIN';
const SEM_LUGAR = {
  IM: 'o emissor não tem campo para a inscrição municipal nesta nota',
  xCpl: 'o emissor não tem campo para o complemento do endereço nesta nota',
  xFant: 'o emissor não tem campo para o nome fantasia nesta nota',
  fone: 'o emissor não tem campo para o telefone do destinatário nesta nota',
  gtin: 'o emissor não tem campo para o código de barras (GTIN) do produto',
} as const;

const ITEM = ['cProd', 'xProd', 'NCM', 'CEST', 'cBenef', 'EXTIPI', 'CFOP', 'cAtivSN', 'uCom', 'qCom_dec', 'vUnCom_cents', 'vUnCom_dec', 'vProd_cents', 'vFrete_cents', 'vSeg_cents',
  'vDesc_cents', 'vOutro_cents', 'indTot', 'xPed', 'nItemPed', 'indEscala', 'CNPJFab', 'DI'] as const;
/** Grupos do imposto com os mesmos nomes dos dois lados. */
const IMPOSTO = ['II', 'ISSQN', 'PISST', 'COFINSST', 'ICMSUFDest', 'IS', 'IBSCBS', 'vTotTrib_cents'] as const;

function endereco(leitor: Leitor | undefined): Json {
  if (!leitor) return {};
  const codigo = leitor.exigir('cMun');
  leitor.semLugar('xCpl', SEM_LUGAR.xCpl);
  return {
    logradouro: leitor.exigir('xLgr'), numero: leitor.exigir('nro'), bairro: leitor.exigir('xBairro'), municipio: municipioDe(leitor, codigo), codigo_municipio: codigo,
    uf: leitor.exigir('UF'), cep: leitor.texto('CEP'),
  };
}

function emitente(leitor: Leitor): Json {
  leitor.semLugar('IM', SEM_LUGAR.IM);
  leitor.semLugar('xFant', SEM_LUGAR.xFant);
  const ender = leitor.grupo('enderEmit');
  if (!ender) leitor.problema('enderEmit', 'endereço do emitente obrigatório no contrato do emissor');
  else if (!ender.tem('CEP')) ender.problema('CEP', 'CEP do estabelecimento emitente obrigatório no contrato do emissor (Configurações fiscais)');
  return semVazio({
    cnpj: leitor.texto('CNPJ'), cpf: leitor.texto('CPF'), nome: leitor.exigir('xNome'), ie: leitor.exigir('IE', 'inscrição estadual do emitente obrigatória'), crt: leitor.exigir('CRT'), tpRegimeIBSCBS: leitor.texto('tpRegimeIBSCBS'),
    ...endereco(ender), telefone: ender?.texto('fone'),
  });
}

function destinatario(leitor: Leitor): Json {
  const estrangeiro = leitor.cru('idEstrangeiro') ?? (Object.hasOwn(leitor.cruInteiro(), 'idEstrangeiro') ? '' : undefined);
  leitor.semLugar('IM', SEM_LUGAR.IM);
  const ender = leitor.grupo('enderDest');
  ender?.semLugar('fone', SEM_LUGAR.fone);
  const dados = semVazio({
    documento: leitor.texto('CNPJ') ?? leitor.texto('CPF'), nome: leitor.texto('xNome'), indIEDest: leitor.texto('indIEDest'), IE: leitor.texto('IE'), email: leitor.texto('email'),
    ...endereco(ender), cPais: ender?.texto('cPais'), xPais: ender?.texto('xPais'),
  });
  // Comprador do exterior sem identificação: `idEstrangeiro` vazio é do leiaute (E03a) e o contrato aceita.
  return estrangeiro === undefined ? dados : { idEstrangeiro: estrangeiro, ...dados };
}

/** Grupo de escolha achatado: `{ ICMS00: {...} }` → `{...}` (o emissor escolhe o grupo pelo CST/CSOSN). */
function achatado(imposto: Leitor, tag: string): unknown {
  return imposto.escolha(tag)?.grupo.cruInteiro(true);
}

function ipi(imposto: Leitor): Json | undefined {
  const leitor = imposto.grupo('IPI');
  if (!leitor) return undefined;
  const cabeca = leitor.copiar('cEnq', 'CNPJProd', 'cSelo', 'qSelo');
  const tributado = leitor.grupo('IPITrib') ?? leitor.grupo('IPINT');
  if (!tributado) leitor.problema('IPITrib', 'IPI sem o grupo tributado ou não tributado');
  return { ...cabeca, ...tributado?.cruInteiro(true) };
}

function item(det: Leitor, indice: number): Json {
  det.fixo('nItem', indice + 1, 'o emissor numera os itens na ordem em que chegam');
  const prod = det.grupo('prod');
  const imposto = det.grupo('imposto');
  if (!prod || !imposto) {
    det.problema(prod ? 'imposto' : 'prod', 'grupo obrigatório');
    return {};
  }
  for (const tag of ['cEAN', 'cEANTrib']) if (prod.texto(tag) !== SEM_GTIN) prod.semLugar(tag, SEM_LUGAR.gtin);
  // O emissor repete a unidade comercial na tributável: diferente disso, a nota sairia com outro dado.
  for (const [tributavel, comercial] of [['uTrib', 'uCom'], ['qTrib_dec', 'qCom_dec'], ['vUnTrib_cents', 'vUnCom_cents'], ['vUnTrib_dec', 'vUnCom_dec']] as const) {
    if (prod.tem(tributavel) && prod.cru(tributavel) !== prod.cru(comercial)) prod.problema(tributavel, `o emissor só aceita a unidade tributável igual à comercial (${comercial})`);
  }
  prod.derivado('uTrib', 'qTrib_dec', 'vUnTrib_cents', 'vUnTrib_dec');
  return semVazio({
    ...prod.copiar(...ITEM), ICMS: achatado(imposto, 'ICMS'), IPI: ipi(imposto), PIS: achatado(imposto, 'PIS'), COFINS: achatado(imposto, 'COFINS'), ...imposto.copiar(...IMPOSTO),
    infAdProd: det.texto('infAdProd'), vItem_cents: det.inteiro('vItem_cents'),
  });
}

function total(leitor: Leitor, itens: readonly Json[]): Json {
  const icms = leitor.grupo('ICMSTot');
  if (!icms) leitor.problema('ICMSTot', 'totais obrigatórios');
  const tot: Json = { ...icms?.cruInteiro(true) };
  const algum = (grupo: (linha: Json) => unknown) => itens.some((linha) => grupo(linha) !== undefined);
  // Zero que nenhum item soma: o emissor recusa o campo (ONB-R27-13). Diferente de zero segue e é recusado lá, como deve.
  if (!algum((linha) => linha.ICMSUFDest)) for (const tag of ['vFCPUFDest_cents', 'vICMSUFDest_cents', 'vICMSUFRemet_cents']) if (tot[tag] === 0) delete tot[tag];
  const reforma = leitor.cru('IBSCBSTot') as Json | undefined;
  if (reforma) {
    const comValores = algum((linha) => (linha.IBSCBS as Json | undefined)?.gIBSCBS);
    const { gIBS, gCBS, ...base } = reforma;
    tot.IBSCBSTot = comValores || !soZeros([gIBS, gCBS]) ? reforma : base;
  }
  return { ...tot, ...leitor.copiar('ISSQNtot', 'ISTot', 'vNFTot_cents') };
}

const soZeros = (valor: unknown): boolean => (typeof valor === 'object' && valor !== null ? Object.values(valor).every(soZeros) : valor === 0 || valor === undefined);

export function nfeParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, modelo: 'nfe' | 'nfce', conferencia: Conferencia): Json {
  const ide = documento.grupo('ide') ?? conferencia.abrir({}, 'documento.ide');
  const corpoEmitente = emitente(emit);
  ide.fixo('mod', modelo === 'nfce' ? '65' : '55', 'modelo diferente do documento pedido');
  ide.fixo('tpEmis', '1', 'o emissor só recebe emissão normal (a contingência é dele)');
  if (ide.tem('cMunFG') && ide.texto('cMunFG') !== corpoEmitente.codigo_municipio) ide.problema('cMunFG', 'o emissor usa o município do emitente como município do fato gerador');
  ide.derivado('cUF', 'cMunFG', 'tpImp', 'procEmi', 'verProc');
  const dest = documento.grupo('dest');
  const itens = documento.lista('det').map(item);
  const totais = documento.grupo('total');
  if (!totais) documento.problema('total', 'totais obrigatórios');
  const adicionais = documento.grupo('infAdic');
  return semVazio({
    dhEmi, natOp: ide.textoAte('natOp', 60), serie: serieDe(ide), ...ide.copiar('tpNF', 'idDest', 'finNFe', 'indFinal', 'indPres', 'indIntermed', 'NFref'),
    emitente: corpoEmitente, destinatario: dest ? destinatario(dest) : undefined, itens, total: totais ? total(totais, itens) : undefined,
    ...documento.copiar('transp', 'pag', 'infIntermed'), infCpl: adicionais?.textoAte('infCpl', 5_000), nfce: modelo === 'nfce' ? {} : undefined,
  });
}
