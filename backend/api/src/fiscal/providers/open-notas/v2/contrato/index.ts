/**
 * R27-B0 (R-27-20): a fronteira entre o envelope do DZ23 e o contrato que o `open_notas_br` publica (commit e hash em
 * `scripts/simuladores/open-notas/contrato/contrato.json`). O envelope continua o mesmo (a Focus também o lê e o `previewHash` é
 * calculado antes dele); aqui ele vira o corpo público do modelo, sem perder dado calado.
 */
import type { DocumentKind, ProviderEventKind } from '../../../fiscal-provider.port.js';
import { NFSE_MUNICIPAL_SEM_EMISSOR } from '../../../provider-errors.js';
import type { OpenNotasV2Body } from '../envelope.mapper.js';
import { OpenNotasV2Error } from '../errors-v2.js';
import { dceParaContrato, nfcomParaContrato, nfgasParaContrato } from './contas.js';
import { Conferencia, semVazio, type AvisoDeContrato, type Json } from './leitor.js';
import { nfeParaContrato } from './nfe.js';
import { nfseNacionalParaContrato, type ConfigFiscalDoEmissor } from './nfse.js';
import { cteOsParaContrato, cteParaContrato, cteSimplificadoParaContrato, mdfeParaContrato, type RegistrosDoEmitente } from './transporte.js';

export type { AvisoDeContrato } from './leitor.js';
export { NFSE_SEM_CLASSIFICACAO, type ConfigFiscalDoEmissor } from './nfse.js';

export interface DadosDoEmissor extends RegistrosDoEmitente {
  /** NFS-e: `GET /v1/me/config-fiscal`. */
  configFiscal?: readonly ConfigFiscalDoEmissor[];
}

/** NFS-e municipal: o emissor só a faz na `/v1` (sem idempotência nem prova do contrato v2). O texto é o mesmo na prévia e na emissão. */
export const NFSE_MUNICIPAL_SEM_MOTOR = NFSE_MUNICIPAL_SEM_EMISSOR;

/** JUNCAO-R27-W1: a NFS-e Nacional recusada antes de sair diz primeiro o que a pessoa faz; o motivo técnico vem depois. */
const NFSE_NACIONAL_O_QUE_FAZER = 'O que fazer: emita esta nota no site do Emissor Nacional da NFS-e. Se a empresa tem conta na Focus NFe, o suporte do DZ23 pode ligá-la para a NFS-e. Motivo: ';

/** Envelope do DZ23 → corpo do contrato. Lança `PEDIDO_INVALIDO` com tudo o que falta ou sobra. */
export function paraContrato(envelope: OpenNotasV2Body, modelo: DocumentKind, dados: DadosDoEmissor = {}): { corpo: Json; avisos: AvisoDeContrato[] } {
  if (modelo === 'nfse') throw new OpenNotasV2Error('MODELO_SEM_MOTOR', { message: NFSE_MUNICIPAL_SEM_MOTOR });
  const conferencia = new Conferencia();
  const emit = conferencia.abrir(envelope.emitente, 'emitente');
  const documento = conferencia.abrir(envelope.documento, 'documento');
  const { dhEmi } = envelope;
  const montar = (): Json => {
    switch (modelo) {
      case 'nfe':
      case 'nfce': return nfeParaContrato(emit, documento, dhEmi, modelo, conferencia);
      case 'nfse_nacional': return nfseNacionalParaContrato(emit, documento, dhEmi, dados.configFiscal ?? [], envelope.ambiente === 'producao' ? 'producao' : 'homologacao', conferencia);
      case 'cte': return cteParaContrato(emit, documento, dhEmi, dados, conferencia);
      case 'cteos': return cteOsParaContrato(emit, documento, dhEmi, conferencia);
      case 'cte_simplificado': return cteSimplificadoParaContrato(emit, documento, dhEmi, dados, conferencia, envelope.ambiente === 'producao');
      case 'mdfe': return mdfeParaContrato(emit, documento, dhEmi, dados, conferencia);
      case 'dce': return dceParaContrato(emit, documento, dhEmi, conferencia);
      case 'nfcom': return nfcomParaContrato(emit, documento, dhEmi, conferencia);
      case 'nfgas': return nfgasParaContrato(emit, documento, dhEmi, conferencia);
    }
  };
  const especifico = montar();
  conferencia.fechar(modelo === 'nfse_nacional' ? NFSE_NACIONAL_O_QUE_FAZER : '');
  return {
    corpo: semVazio({ referencia: envelope.referencia, substitui_referencia: envelope.substitui_referencia, ambiente: envelope.ambiente, calculo: envelope.calculo, ...especifico }),
    avisos: conferencia.avisos,
  };
}

/* ------------------------------------------------------------------------------------------- eventos */

/** Nome do evento no contrato, quando difere do DZ23. */
const TIPO_NO_CONTRATO: Partial<Record<ProviderEventKind, string>> = { cancelamento_comprovante_entrega: 'cancelamento_comprovante', informacoes_gtv: 'gtv' };

export function tipoDoEvento(kind: string): string {
  return TIPO_NO_CONTRATO[kind as ProviderEventKind] ?? kind;
}

/** Eventos que o DZ23 conhece e que não saem pelo emissor de hoje, com o motivo para a tela. */
export const EVENTOS_INDISPONIVEIS: Partial<Record<DocumentKind, Partial<Record<ProviderEventKind, string>>>> = (() => {
  const comprovante = 'O emissor fiscal calcula o hash a partir da imagem do comprovante, e o DZ23 só guarda o hash.';
  const epec = 'O emissor fiscal não faz a emissão prévia em contingência (EPEC).';
  const desacordo = 'O emissor fiscal só registra o desacordo sobre CT-e recebido.';
  const cte = { comprovante_entrega: comprovante, epec, desacordo, cancelamento_desacordo: desacordo };
  return {
    nfe: { epec, rtc: 'O emissor fiscal ainda não faz os eventos da reforma tributária no contrato v2.' },
    cte, cte_simplificado: cte, cteos: { informacoes_gtv: 'O DZ23 ainda não monta a guia de transporte de valores.', desacordo, cancelamento_desacordo: desacordo },
    mdfe: { pagamento_operacao: 'O DZ23 ainda não monta o pagamento da operação do MDF-e.' },
  };
})();

/** `dados` do evento no vocabulário do contrato (o emissor recusa campo desconhecido). */
export function dadosDoEvento(modelo: DocumentKind, kind: ProviderEventKind, dados: Readonly<Record<string, unknown>>): { dados: Json; avisos: AvisoDeContrato[] } {
  const conferencia = new Conferencia();
  const leitor = conferencia.abrir(dados, 'dados');
  const montar = (): Json => {
    switch (kind) {
      case 'cancelamento':
        // NFS-e (Anexo II): 1 erro na emissão, 2 serviço não prestado, 9 outros. O DZ23 não pergunta o código: vai 9 com o texto.
        return modelo === 'nfse_nacional' ? { c_motivo: '9', x_motivo: leitor.exigir('xJust') } : { justificativa: leitor.exigir('xJust') };
      case 'carta_correcao': {
        if (modelo === 'nfe') return { correcao: leitor.exigir('xCorrecao') };
        // No CT-e a carta é por campo (MOC CT-e 4.00, IP03 a IP07); o texto corrido do DZ23 fica só no DZ23.
        const correcoes = leitor.lista('infCorrecao').map((item) => {
          const numero = item.cru('nroItemAlterado');
          return semVazio({
            grupo: item.exigir('grupoAlterado'), campo: item.exigir('campoAlterado'), valor: item.exigir('valorAlterado'), item: numero === undefined ? undefined : Number(numero),
          });
        });
        if (correcoes.length === 0) leitor.problema('infCorrecao', 'a carta de correção do CT-e precisa do grupo, do campo e do valor corrigidos');
        leitor.semLugar('xCorrecao', 'a carta de correção do CT-e vai por campo corrigido; o texto corrido fica só no DZ23');
        return { correcoes };
      }
      case 'cancelamento_comprovante_entrega': return { protocolo_comprovante: leitor.exigir('nProtCE') };
      case 'encerramento':
        // A UF do encerramento sai do município (o emissor a lê dos 2 primeiros dígitos).
        if (leitor.tem('cUF') && String(leitor.cru('cUF')) !== String(leitor.cru('cMun') ?? '').slice(0, 2)) leitor.problema('cUF', 'a UF do encerramento difere da UF do município');
        leitor.derivado('nProt', 'cUF');
        return semVazio({ municipio_ibge: leitor.exigir('cMun'), data_encerramento: leitor.texto('dtEnc') });
      case 'inclusao_condutor': return { nome: leitor.exigir('xNome'), cpf: leitor.exigir('CPF') };
      case 'inclusao_dfe':
        leitor.derivado('nProt');
        return {
          municipio_carregamento_ibge: leitor.exigir('cMunCarrega'), municipio_carregamento: leitor.exigir('xMunCarrega'),
          documentos: leitor.lista('infDoc').map((item) => ({ municipio_descarga_ibge: item.exigir('cMunDescarga'), municipio_descarga: item.exigir('xMunDescarga'), chave_nfe: item.exigir('chNFe') })),
        };
      default: throw new OpenNotasV2Error('CAPACIDADE_INDISPONIVEL', { message: EVENTOS_INDISPONIVEIS[modelo]?.[kind] ?? `Evento "${kind}". Nada foi enviado.` });
    }
  };
  const corpo = montar();
  conferencia.fechar();
  return { dados: corpo, avisos: conferencia.avisos };
}
