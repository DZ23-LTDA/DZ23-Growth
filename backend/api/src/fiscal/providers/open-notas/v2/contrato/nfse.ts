/**
 * NFS-e Nacional → `PedidoNfseV2In` do contrato publicado do `open_notas_br`: o corpo é o `infDPS` do leiaute, com as mesmas tags do envelope do
 * DZ23. Serviço, NBS, ISS, retenções, desconto, IBS/CBS, regime e inscrição municipal saem do pedido; da configuração fiscal do tenant o emissor
 * tira só o ambiente, a série, o número e a adesão do município, e por isso ela é lida antes (`GET /v1/me/config-fiscal`).
 *
 * O contrato é fechado: campo que ele não conhece volta recusado, sem ser enviado à autoridade. Aqui ficam só as regras em que a DPS quer MENOS
 * do que o DZ23 sabe (Anexo I v1.02): a alíquota do ISS que o município calcula e o indicador de tributos aproximados, que só o MEI usa.
 */
import { semVazio, type Conferencia, type Json, type Leitor } from './leitor.js';

/** Emissor que não declara `conteudo_fiscal_no_pedido`: a nota sairia da configuração dele, e não da venda. A venda avisa antes. */
export const NFSE_SEM_CLASSIFICACAO = 'o emissor ainda não informa como classifica o IBS e a CBS do serviço, e o DZ23 não consegue garantir que a nota saia igual à venda';

/** O que interessa de `TenantFiscalConfigOut`. */
export interface ConfigFiscalDoEmissor { municipio_ibge?: unknown; ambiente?: unknown; aderente_emissor_nacional?: unknown }

const PERCENTUAIS = ['pAliq_ppm', 'pAliqPis_ppm', 'pAliqCofins_ppm'] as const;

/** A DPS leva 2 casas no percentual: o que não cabe é problema, nunca arredondado. */
function conferirPercentuais(grupo: Leitor | undefined): void {
  for (const tag of PERCENTUAIS) if (grupo?.tem(tag)) grupo.percentual(tag, 2);
}

function tributacao(trib: Leitor | undefined, regime: string | undefined, apuracao: string | undefined): Json {
  const municipal = trib?.grupo('tribMun');
  conferirPercentuais(municipal);
  const tribMun = { ...municipal?.cruInteiro(true) };
  if (tribMun.pAliq_ppm !== undefined) {
    const retido = tribMun.tpRetISSQN !== '1';
    // Anexo I v1.02: E0617 (não optante em município ativo no padrão nacional), E0600 (MEI), E0625 e E0631 (ISS dentro do DAS, sem retenção).
    if (regime === '1') {
      municipal!.conferencia.aviso('documento.valores.trib.tribMun.pAliq_ppm', 'na NFS-e nacional a alíquota do ISS é a que o município cadastrou, e a nota não a recebe do prestador');
      delete tribMun.pAliq_ppm;
    } else if (regime === '2' || (apuracao === '1' && !retido)) delete tribMun.pAliq_ppm;
  }
  const federal = trib?.grupo('tribFed');
  const piscofins = federal?.grupo('piscofins');
  conferirPercentuais(piscofins);
  piscofins?.cruInteiro(true);
  const total = trib?.grupo('totTrib');
  const totTrib = { ...total?.cruInteiro(true) };
  if (regime !== '2' && totTrib.indTotTrib !== undefined) {
    // E0712 e E0713: só o MEI pode dizer que não informa.
    delete totTrib.indTotTrib;
    total!.conferencia.aviso('documento.valores.trib.totTrib', 'o DZ23 ainda não calcula os tributos aproximados do serviço, e a nota os mostra zerados (Lei 12.741/2012)');
  }
  return semVazio({
    tribMun, tribFed: federal?.cruInteiro(true), totTrib: Object.keys(totTrib).length > 0 ? totTrib : undefined,
  });
}

export function nfseNacionalParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, configs: readonly ConfigFiscalDoEmissor[], ambiente: 'homologacao' | 'producao', conferencia: Conferencia): Json {
  const regTrib = emit.grupo('regTrib');
  const regime = regTrib?.exigir('opSimpNac');
  const apuracao = regTrib?.texto('regApTribSN');
  // O que o grupo `prest` da DPS não tem e a NF-e tem.
  emit.derivado('IE', 'CRT', 'enderEmit');
  const emitente = semVazio({ ...emit.copiar('CNPJ', 'IM', 'xNome', 'end', 'fone', 'email'), regTrib: regTrib?.cruInteiro(true) });

  const municipio = documento.exigir('cLocEmi');
  // O emissor guarda uma configuração por município e ambiente: vale a do ambiente da nota (a simulação lê a de homologação, que é também a
  // do cadastro sem ambiente), nunca a de outro.
  const config = configs.find((item) => item.municipio_ibge === municipio && (item.ambiente ?? 'homologacao') === ambiente);
  if (!config) {
    documento.problema('cLocEmi', `o emissor fiscal não tem a configuração fiscal do município ${String(municipio)} para ${ambiente === 'producao' ? 'produção' : 'homologação'}: cadastre-a no emissor fiscal (PUT /v1/me/config-fiscal)`);
  }
  else if (config.aderente_emissor_nacional === false) documento.problema('cLocEmi', 'no emissor fiscal este município não está marcado como do Emissor Nacional');

  const serv = documento.grupo('serv');
  const servico = serv?.grupo('cServ');
  const cServ = { ...servico?.cruInteiro(true) };
  if (typeof cServ.cTribMun === 'string' && !/^\d{3}$/u.test(cServ.cTribMun)) {
    conferencia.aviso('documento.serv.cServ.cTribMun', 'o código do município na nota nacional tem 3 dígitos, e o cadastrado no DZ23 é outro');
    delete cServ.cTribMun;
  }

  const valores = documento.grupo('valores');
  const trib = tributacao(valores?.grupo('trib'), regime, apuracao);
  return {
    dhEmi, emitente,
    documento: {
      ...documento.cruInteiro(true),
      ...(serv ? { serv: { ...serv.cruInteiro(true), cServ } } : {}),
      ...(valores ? { valores: { ...valores.cruInteiro(true), trib } } : {}),
    },
  };
}
