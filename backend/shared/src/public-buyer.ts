/**
 * R27-B6 (P9): quem compra é órgão público? Da Reforma em diante a venda ao poder público leva CBS e IBS reduzidos e com destino próprio (LC
 * 214/2025, arts. 472 e 473, na redação da LC 227/2026). O DZ23 ainda não calcula isso (PEND-260): em vez de cobrar um valor e emitir outro,
 * a venda e a nota recusam aqui, com o que a pessoa pode fazer. Regra única para orçamento, venda, caixa, OS, contrato, nota e telas.
 *
 * Os nomes da natureza jurídica são os da tabela que o cartão do CNPJ mostra: Anexo V da IN RFB 2.119/2022. Nome fora dela não decide nada.
 */
export const BUYER_TYPES = ['particular', 'uniao', 'estado', 'distrito_federal', 'municipio', 'consorcio_publico', 'comite_gestor'] as const;
export type BuyerType = (typeof BUYER_TYPES)[number];

export const BUYER_TYPE_LABELS: Readonly<Record<BuyerType, string>> = {
  particular: 'Particular (não é órgão público)',
  uniao: 'Órgão, autarquia ou fundação federal',
  estado: 'Órgão, autarquia ou fundação estadual',
  distrito_federal: 'Órgão, autarquia ou fundação do Distrito Federal',
  municipio: 'Prefeitura, órgão, autarquia ou fundação municipal',
  consorcio_publico: 'Consórcio público',
  comite_gestor: 'Comitê Gestor do IBS',
};

export const isBuyerType = (value: unknown): value is BuyerType => (BUYER_TYPES as readonly unknown[]).includes(value);

const plain = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/\s+/gu, ' ').trim();

/** Os grupos 2 a 5 da tabela: empresa, entidade sem fins lucrativos, pessoa física e organização internacional. */
const PRIVATE_NATURE = new RegExp(`^(\\d{3}-?\\d[ -]*)?(${[
  'SOCIEDADE', 'EMPRESA', 'EMPRESARIO INDIVIDUAL', 'COOPERATIVAS?', 'CONSORCIO (DE SOCIEDADES|SIMPLES)', 'GRUPO DE SOCIEDADES', 'ESTABELECIMENTO, NO BRASIL', 'FUNDO(/CLUBE DE INVESTIMENTO| PRIVADO)', 'INVESTIDOR NAO RESIDENTE',
  'SERVICO (NOTARIAL|SOCIAL AUTONOMO)', 'FUNDACAO (PRIVADA|OU ASSOCIACAO DOMICILIADA)', 'CONDOMINIO', 'COMISSAO DE CONCILIACAO', 'ENTIDADE (DE MEDIACAO|SINDICAL)', 'ORGANIZACAO (RELIGIOSA|SOCIAL|INTERNACIONAL)',
  'COMUNIDADE INDIGENA', 'ORGAO DE DIRECAO', 'COMITE FINANCEIRO', 'FRENTE PLEBISCITARIA', 'ASSOCIACAO PRIVADA', 'CANDIDATO', 'PRODUTOR RURAL', 'REPRESENTACAO DIPLOMATICA', 'OUTRAS INSTITUICOES EXTRATERRITORIAIS',
].join('|')})\\b`, 'u');

/** O tipo pela natureza jurídica do CNPJ; `null` = a natureza não decide (ou não veio) e a pessoa escolhe. */
export function buyerTypeFromLegalNature(legalNature: string | null | undefined, uf?: string | null): BuyerType | null {
  const nature = plain(legalNature ?? '');
  if (nature === '') return null;
  if (/CONSORCIO PUBLICO DE DIREITO PUBLICO/u.test(nature)) return 'consorcio_publico';
  // Direito privado criado pelo poder público e organismo de vários países: a lei fala de direito público interno.
  if (/DE DIREITO PRIVADO|POLINACIONAL/u.test(nature)) return null;
  if (/ORGAO PUBLICO|AUTARQUIA|FUNDACAO PUBLICA|FUNDO PUBLICO|\bUNIAO$|ESTADO OU DISTRITO FEDERAL$|\bMUNICIPIO$/u.test(nature)) {
    if (/MUNICIPAL/u.test(nature) || /\bMUNICIPIO$/u.test(nature)) return 'municipio';
    if (/ESTADUAL|DISTRITO FEDERAL|DISTRITAL/u.test(nature)) return plain(uf ?? '') === 'DF' ? 'distrito_federal' : 'estado';
    return /FEDERAL/u.test(nature) || /\bUNIAO$/u.test(nature) ? 'uniao' : null;
  }
  return PRIVATE_NATURE.test(nature) ? 'particular' : null;
}

const PRIVATE_NAME = /\b(LTDA|EIRELI|EPP|ASSOCIACAO|SINDICATO|COOPERATIVA|CLUBE|IGREJA|CONDOMINIO)\b|\bS[./ ]?A\.?$/u;
const PUBLIC_NAME = new RegExp([
  '^(PREFEITURA|MUNICIPIO|ESTADO) D', '^(MUNICIPIO|ESTADO) ', '^UNIAO FEDERAL', '\\bPREFEITURA MUNICIPAL\\b', '\\bCAMARA (MUNICIPAL|DE VEREADORES|DOS DEPUTADOS)\\b', '\\bSENADO FEDERAL\\b',
  '\\b(ASSEMBLEIA|CAMARA) LEGISLATIVA\\b', '\\bGOVERNO D(O|E) (ESTADO|DISTRITO)\\b', '\\bDISTRITO FEDERAL\\b', '\\bPRESIDENCIA DA REPUBLICA\\b',
  '\\bMINISTERIO (PUBLICO|D[AEO]S? (SAUDE|EDUCACAO|FAZENDA|DEFESA|JUSTICA|AGRICULTURA|CULTURA|TRABALHO|TRANSPORTES|TURISMO|ESPORTE|MEIO AMBIENTE|MINAS|PLANEJAMENTO|GESTAO|CIENCIA|CIDADES|RELACOES EXTERIORES))\\b',
  '^SECRETARIA\\b', '\\bSECRETARIA (MUNICIPAL|ESTADUAL|DE ESTADO)\\b', '\\bTRIBUNAL (DE|REGIONAL|SUPERIOR)\\b', '\\b(DEFENSORIA|PROCURADORIA)\\b', '^AUTARQUIA\\b', '\\bSERVICO AUTONOMO DE AGUA\\b',
  '\\b(UNIVERSIDADE|INSTITUTO) (FEDERAL|ESTADUAL|MUNICIPAL)\\b', '\\bFUNDO (MUNICIPAL|ESTADUAL|NACIONAL)\\b', '\\bPOLICIA (MILITAR|CIVIL|FEDERAL|RODOVIARIA)\\b', '\\bCORPO DE BOMBEIROS\\b',
  '\\bDEPARTAMENTO (MUNICIPAL|ESTADUAL|NACIONAL)\\b', '\\bCONSORCIO (PUBLICO|INTERMUNICIPAL)\\b', '\\bINSTITUTO NACIONAL D', '\\bCOMITE GESTOR DO (IBS|IMPOSTO)\\b',
].join('|'), 'u');

/** Firma que só empresa de direito privado usa (Código Civil, arts. 1.158 e 1.160): nenhum órgão, autarquia ou fundação pública termina assim. */
const PRIVATE_FIRM = /\b(LTDA|LIMITADA|EIRELI|S[./ ]?A)\b\.?( (ME|EPP))?$/u;

/** O nome lembra órgão público? É só motivo para perguntar; quem decide é a pessoa ou a natureza jurídica. */
export function looksLikePublicBuyer(name: string | null | undefined): boolean {
  const text = plain(name ?? '');
  return PUBLIC_NAME.test(text) && !PRIVATE_NAME.test(text);
}

export interface BuyerFacts { kind: string; name: string; buyerType?: BuyerType | null }

/** Empresa sem tipo de comprador: pergunta antes de vender ou emitir, a não ser que a própria firma diga que é particular. */
export const needsBuyerType = (buyer: BuyerFacts): boolean => buyer.kind === 'pj' && !buyer.buyerType && (looksLikePublicBuyer(buyer.name) || !PRIVATE_FIRM.test(plain(buyer.name)));

export const PUBLIC_BUYER_CODES = ['PUBLIC_BUYER_UNCONFIRMED', 'PUBLIC_BUYER_UNSUPPORTED'] as const;
export type PublicBuyerCode = (typeof PUBLIC_BUYER_CODES)[number];
export const isPublicBuyerCode = (code: unknown): code is PublicBuyerCode => (PUBLIC_BUYER_CODES as readonly unknown[]).includes(code);

export interface PublicBuyerRefusal { code: PublicBuyerCode; message: string; nextStep: string }

/**
 * A recusa para este comprador, ou `null`. Quem chama só pergunta para operação da Reforma em diante e empresa que cobra CBS e IBS: o Simples
 * na guia única e o MEI ficam fora (LC 214, art. 472). A lei também deixa de fora a compra presencial dispensada de licitação; isso é da
 * compra, não do cadastro, e o DZ23 ainda não pergunta (PEND-260). A mensagem nunca leva o nome do cliente.
 */
export function publicBuyerRefusal(buyer: BuyerFacts | null | undefined): PublicBuyerRefusal | null {
  if (!buyer || buyer.kind !== 'pj') return null;
  if (needsBuyerType(buyer)) {
    const doubt = looksLikePublicBuyer(buyer.name) ? 'Este cliente parece ser um órgão público, e o cadastro não confirma.' : 'O cadastro deste cliente não diz se ele é particular ou órgão público.';
    return { code: 'PUBLIC_BUYER_UNCONFIRMED', message: doubt + ' Com a cobrança de CBS e IBS, o imposto da venda depende disso.',
      nextStep: 'Abra o cadastro do cliente, escolha o tipo de comprador na parte Fiscal e tente de novo. É só uma vez por cliente.' };
  }
  if (!buyer.buyerType || buyer.buyerType === 'particular') return null;
  return { code: 'PUBLIC_BUYER_UNSUPPORTED', message: 'O cliente é órgão público. Com a cobrança de CBS e IBS, a venda para ele leva os dois reduzidos, e o DZ23 ainda não faz essa conta.',
    nextStep: 'Se ele não é órgão público, corrija o tipo de comprador no cadastro do cliente. Se é, combine com o seu contador como emitir esta nota até o DZ23 calcular a redução.' };
}
