/**
 * R27-B0: NFS-e Nacional → `NfseNacionalV2In` do contrato publicado do `open_notas_br`. O pedido público só leva valor, descrição,
 * competência e tomador: código do serviço, alíquota do ISS, regime e IBS/CBS o emissor tira da CONFIGURAÇÃO FISCAL do tenant
 * (`capacidades` → `tributos: configuracao_do_tenant`). Para a nota não sair com um serviço ou um imposto diferente do que a pessoa viu
 * na prévia, o DZ23 lê essa configuração (`GET /v1/me/config-fiscal`) e só emite se ela disser o MESMO que o cálculo.
 *
 * O que muda dinheiro ou tributo e não cabe no pedido nem pode ser conferido na configuração recusa (retenção de ISS ou federal,
 * desconto, IBS/CBS, prestação em outro município, regime especial, tomador no exterior). O resto vira aviso (NBS, código municipal,
 * endereço e inscrição municipal do tomador).
 */
import { semVazio, type Conferencia, type Json, type Leitor } from './leitor.js';

/** Enquanto o contrato do emissor não publicar a classificação, toda NFS-e com IBS/CBS recusa; a venda avisa antes (`origins/sale-emitter`). */
export const NFSE_SEM_CLASSIFICACAO = 'o emissor ainda não informa como classifica o IBS e a CBS do serviço, e o DZ23 não consegue garantir que a nota saia igual à venda';

/** O que interessa de `TenantFiscalConfigOut`. */
export interface ConfigFiscalDoEmissor {
  municipio_ibge?: unknown; ambiente?: unknown; aderente_emissor_nacional?: unknown; codigo_tributacao_nacional?: unknown; aliquota_iss?: unknown; simples_nacional?: unknown;
  optante_mei?: unknown; inscricao_municipal?: unknown;
}

const NA_CONFIGURACAO = 'corrija a configuração fiscal da empresa no emissor fiscal (PUT /v1/me/config-fiscal)';

/** Fração em texto (`0.0200`) → ppm inteiro, sem ponto flutuante. */
function fracaoEmPpm(valor: unknown): number | null {
  const achado = typeof valor === 'string' ? /^(\d+)(?:\.(\d+))?$/u.exec(valor.trim()) : null;
  if (!achado) return null;
  const decimais = (achado[2] ?? '').replace(/0+$/u, '');
  return decimais.length > 6 ? null : Number(`${achado[1]}${decimais.padEnd(6, '0')}`);
}

const digitos = (valor: unknown) => String(valor ?? '').replace(/\D/gu, '');

function conferirConfiguracao(documento: Leitor, dados: { municipio: string | undefined; servico: string | undefined; aliquota: number | undefined; simples: string | undefined; inscricao: string | undefined }, configs: readonly ConfigFiscalDoEmissor[], conferencia: Conferencia, producao: boolean): void {
  // O emissor pode guardar uma configuração por ambiente: vale a do ambiente da nota (a simulação lê a de homologação).
  const doMunicipio = configs.filter((item) => item.municipio_ibge === dados.municipio);
  const config = doMunicipio.find((item) => (item.ambiente === 'producao') === producao) ?? doMunicipio[0];
  if (!config) {
    documento.problema('cLocEmi', `o emissor fiscal não tem a configuração fiscal do município ${String(dados.municipio)}: ${NA_CONFIGURACAO}`);
    return;
  }
  if (config.aderente_emissor_nacional === false) documento.problema('cLocEmi', 'no emissor fiscal este município não está marcado como do Emissor Nacional');
  if (digitos(config.codigo_tributacao_nacional) !== digitos(dados.servico)) {
    documento.problema('serv.cServ.cTribNac', `a nota é do serviço ${String(dados.servico)} e o emissor fiscal está configurado com ${String(config.codigo_tributacao_nacional ?? 'nenhum')}: ${NA_CONFIGURACAO}`);
  }
  const regime = config.optante_mei === true ? '2' : config.simples_nacional === true ? '3' : '1';
  if (dados.simples !== undefined && dados.simples !== regime) documento.problema('emitente.regTrib.opSimpNac', `o regime da nota (${dados.simples}) difere do configurado no emissor fiscal (${regime}): ${NA_CONFIGURACAO}`);
  const aliquota = fracaoEmPpm(config.aliquota_iss);
  if (dados.aliquota !== undefined && aliquota !== dados.aliquota) {
    documento.problema('valores.trib.tribMun.pAliq_ppm', `o ISS do DZ23 é de ${dados.aliquota / 10_000}% e o do emissor fiscal é ${aliquota === null ? 'não informado' : `${aliquota / 10_000}%`}: ${NA_CONFIGURACAO}`);
  }
  if (dados.inscricao && digitos(config.inscricao_municipal) !== digitos(dados.inscricao)) conferencia.aviso('emitente.IM', 'a inscrição municipal sai da configuração do emissor fiscal, que está diferente (ou vazia)');
}

export function nfseNacionalParaContrato(emit: Leitor, documento: Leitor, dhEmi: string, configs: readonly ConfigFiscalDoEmissor[], conferencia: Conferencia, producao: boolean): Json {
  const regime = emit.grupo('regTrib');
  const simples = regime?.texto('opSimpNac');
  regime?.fixo('regEspTrib', '0', 'o regime especial do ISS não cabe no pedido e o emissor fiscal não o publica na configuração');
  regime?.fixo('regApTribSN', '1', 'a apuração do Simples fora do DAS não cabe no pedido do emissor fiscal');
  const inscricao = emit.texto('IM');
  emit.derivado('CNPJ', 'xNome', 'end', 'IE', 'CRT', 'enderEmit');

  const municipio = documento.exigir('cLocEmi');
  const competencia = documento.exigir('dCompet');
  documento.fixo('tpEmit', '1', 'o emissor só recebe a NFS-e do próprio prestador');
  // O emissor põe em `dCompet` o dia da emissão: outro dia sairia diferente na nota.
  if (competencia !== undefined && competencia !== dhEmi.slice(0, 10)) conferencia.aviso('documento.dCompet', `o emissor usa o dia da emissão como competência na nota (o DZ23 pediu ${competencia})`);

  const serv = documento.grupo('serv');
  const local = serv?.grupo('locPrest')?.texto('cLocPrestacao');
  if (local !== undefined && local !== municipio) documento.problema('serv.locPrest.cLocPrestacao', 'o emissor só faz serviço prestado no município do estabelecimento');
  const servico = serv?.grupo('cServ');
  const codigo = servico?.exigir('cTribNac');
  servico?.semLugar('cTribMun', 'o código de tributação do município sai da configuração do emissor, que não o publica para conferência');
  servico?.semLugar('cNBS', 'o emissor não tem campo para o código NBS no pedido da NFS-e');

  const toma = documento.grupo('toma');
  if (toma?.tem('NIF') || toma?.tem('cNaoNIF')) toma.problema('NIF', 'o emissor não faz NFS-e para tomador no exterior');
  toma?.derivado('NIF', 'cNaoNIF');
  toma?.semLugar('IM', 'o emissor não tem campo para a inscrição municipal do tomador');
  toma?.semLugar('end', 'o emissor não tem campo para o endereço do tomador da NFS-e');
  toma?.semLugar('fone', 'o emissor não tem campo para o telefone do tomador da NFS-e');

  const valores = documento.grupo('valores');
  if (valores?.grupo('vDescCondIncond')?.inteiro('vDescIncond_cents')) valores.problema('vDescCondIncond.vDescIncond_cents', 'o emissor não tem campo para o desconto da NFS-e');
  const trib = valores?.grupo('trib');
  const municipal = trib?.grupo('tribMun');
  municipal?.fixo('tribISSQN', '1', 'o emissor só faz NFS-e com ISS tributável (imunidade, exportação e não incidência ficam fora)');
  municipal?.fixo('tpRetISSQN', '1', 'o emissor não recebe NFS-e com ISS retido pelo tomador');
  const aliquota = municipal?.inteiro('pAliq_ppm');
  if (trib?.cru('tribFed') !== undefined) trib.problema('tribFed', 'o emissor não tem campo para PIS, COFINS nem retenções federais na NFS-e');
  trib?.derivado('totTrib');
  if (documento.cru('IBSCBS') !== undefined) documento.problema('IBSCBS', NFSE_SEM_CLASSIFICACAO);

  conferirConfiguracao(documento, { municipio, servico: codigo, aliquota, simples, inscricao }, configs, conferencia, producao);
  return semVazio({
    valor: valores?.grupo('vServPrest')?.exigirDinheiro('vServ_cents'), descricao: servico?.textoAte('xDescServ', 2_000), competencia: competencia?.slice(0, 7),
    tomador_documento: toma?.texto('CNPJ') ?? toma?.texto('CPF'), tomador_nome: toma?.textoAte('xNome', 200), tomador_email: toma?.texto('email'), municipio_ibge: municipio, origem: 'dz23',
  });
}
