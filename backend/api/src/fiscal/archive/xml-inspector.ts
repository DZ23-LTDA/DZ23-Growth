/**
 * F4-G1: inspetor de XML fiscal SEM parser de DTD (XXE impossível por desenho, Stack do plano; mesma regra do leitor de
 * planilhas da F2): DOCTYPE, ENTITY, qualquer outra declaração `<!…>` e instrução de processamento além da declaração
 * XML são recusados ANTES de ler qualquer dado (`FISCAL_XML_UNSAFE`); só as 5 entidades do XML e a referência numérica
 * são decodificadas; entidade nomeada desconhecida também é recusada. Até 1 MiB, UTF-8 estrito, uma raiz, tags
 * balanceadas (senão `FISCAL_XML_INVALID`).
 *
 * Lê do leiaute de cada modelo (NF-e/NFC-e, CT-e, CT-e OS, MDF-e, DC-e, NFCom, NFGas, NFS-e municipal e Nacional,
 * eventos) e do simulador do `open_notas_br` (raiz do modelo, `inf Id="SIM<chave>"`, marca SIMULADOR-DZ23): chave,
 * CNPJ do emitente, protocolo, cStat e tpAmb do protocolo/retorno, número e código de verificação (NFS-e), tipo e
 * sequência do evento. Chave do `Id` diferente da chave do protocolo → chave nula (o arquivo não prova nada).
 * Erros nunca trazem o conteúdo do XML.
 */

import { FiscalArchiveError, MAX_FISCAL_XML_BYTES } from './archive.types.js';

export type FiscalXmlKind = 'nfe' | 'nfce' | 'nfse' | 'cte' | 'cteos' | 'mdfe' | 'dce' | 'nfcom' | 'nfgas' | 'evento' | 'desconhecido';

export interface FiscalXmlInspection {
  kind: FiscalXmlKind;
  accessKey: string | null;
  emitterCnpj: string | null;
  protocol: string | null;
  statusCode: string | null;
  environment: '1' | '2' | null;
  /** Marca SIMULADOR-DZ23 (simulador local; nunca vale como nota). */
  simulated: boolean;
  number: string | null;
  verificationCode: string | null;
  eventType: string | null;
  eventSequence: number | null;
  /** FIX-O9: `dhRegEvento` do retorno do evento (`retEvento`), lido da árvore (nunca de comentário ou CDATA). */
  eventRegisteredAt: string | null;
}

export const SIMULATOR_XML_MARK = 'SIMULADOR-DZ23';
/** JUNCAO-R27-W1: o ambiente de simulação do emissor de verdade assina assim (`verAplic`). Sem isto a nota simulada dele passaria por de homologação. */
const EMITTER_SIMULATION_MARK = 'SIMULADOR-ONB';

const KEY44 = /^[0-9]{6}[0-9A-Z]{12}[0-9]{26}$/u;
const KEY50 = /^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$/u;
const NAME = /^[A-Za-z_][\w.:-]*$/u;
const ATTRIBUTE = /\s*([A-Za-z_][\w.:-]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/uy;
const PROTOCOL = /^[0-9A-Za-z./-]{1,60}$/u;
const KEY_ELEMENTS = new Set(['chNFe', 'chCTe', 'chMDFe', 'chDCe', 'chNFCom', 'chNFGas', 'chNFSe', 'chave', 'chaveAcesso']);

const ROOT_KINDS: Readonly<Record<string, FiscalXmlKind>> = {
  nfeProc: 'nfe', NFe: 'nfe',
  cteProc: 'cte', CTe: 'cte', CTeSimp: 'cte', cteSimpProc: 'cte',
  cteOSProc: 'cteos', CTeOS: 'cteos',
  mdfeProc: 'mdfe', MDFe: 'mdfe',
  dceProc: 'dce', DCe: 'dce',
  nfcomProc: 'nfcom', NFCom: 'nfcom',
  nfgasProc: 'nfgas', NFGas: 'nfgas',
  CompNfse: 'nfse', Nfse: 'nfse', NFSe: 'nfse',
};

interface XmlElement {
  name: string;
  path: readonly string[];
  attributes: Readonly<Record<string, string>>;
  text: string;
  /** Posição na lista plana e a do pai (-1 na raiz). */
  index: number;
  parent: number;
}

const invalid = (reason: string) => new FiscalArchiveError('FISCAL_XML_INVALID', { reason });
const unsafe = (reason: string) => new FiscalArchiveError('FISCAL_XML_UNSAFE', { reason });
const localName = (name: string) => name.slice(name.lastIndexOf(':') + 1);

function decodeEntities(value: string): string {
  let out = '';
  let index = 0;
  while (index < value.length) {
    const amp = value.indexOf('&', index);
    if (amp < 0) {
      out += value.slice(index);
      break;
    }
    out += value.slice(index, amp);
    const rest = value.slice(amp, amp + 16);
    const known = /^&(lt|gt|amp|quot|apos|#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6});/u.exec(rest);
    if (!known) {
      if (/^&[A-Za-z_][\w.-]*;/u.test(value.slice(amp, amp + 80))) throw unsafe('entidade_nao_definida');
      throw invalid('e_comercial_solto');
    }
    const entity = known[1]!;
    if (entity.startsWith('#')) {
      const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) throw invalid('referencia_numerica');
      out += String.fromCodePoint(code);
    } else {
      out += { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[entity as 'lt'];
    }
    index = amp + known[0].length;
  }
  return out;
}

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  ATTRIBUTE.lastIndex = 0;
  let position = 0;
  while (position < source.length) {
    if (/^\s*$/u.test(source.slice(position))) break;
    ATTRIBUTE.lastIndex = position;
    const match = ATTRIBUTE.exec(source);
    if (!match || match.index !== position) throw invalid('atributo');
    attributes[localName(match[1]!)] = decodeEntities(match[3] ?? match[4] ?? '');
    position = ATTRIBUTE.lastIndex;
  }
  return attributes;
}

/** Lista plana dos elementos, em ordem, com o texto direto de cada um. */
function parse(text: string): XmlElement[] {
  const elements: XmlElement[] = [];
  const stack: Array<{ raw: string; element: XmlElement }> = [];
  let rootSeen = false;
  let rootClosed = false;
  let index = 0;
  if (text.startsWith('<?xml')) {
    const end = text.indexOf('?>');
    if (end < 0 || !/^<\?xml\s[^<>?]*\?>$/u.test(text.slice(0, end + 2))) throw invalid('declaracao');
    index = end + 2;
  }
  while (index < text.length) {
    const lt = text.indexOf('<', index);
    const chunk = lt < 0 ? text.slice(index) : text.slice(index, lt);
    if (chunk.length > 0) {
      if (stack.length === 0) {
        if (chunk.trim() !== '') throw invalid('texto_fora_da_raiz');
      } else {
        stack[stack.length - 1]!.element.text += decodeEntities(chunk);
      }
    }
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end < 0) throw invalid('comentario');
      index = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end < 0 || stack.length === 0) throw invalid('cdata');
      stack[stack.length - 1]!.element.text += text.slice(lt + 9, end);
      index = end + 3;
      continue;
    }
    if (text.startsWith('<!', lt)) throw unsafe('declaracao_dtd');
    if (text.startsWith('<?', lt)) throw unsafe('instrucao_de_processamento');
    const gt = text.indexOf('>', lt + 1);
    if (gt < 0) throw invalid('tag_aberta');
    const inside = text.slice(lt + 1, gt);
    if (inside.includes('<')) throw invalid('tag_malformada');
    if (inside.startsWith('/')) {
      const name = inside.slice(1).trim();
      const open = stack.pop();
      if (!open || open.raw !== name) throw invalid('tag_desbalanceada');
      if (stack.length === 0) rootClosed = true;
      index = gt + 1;
      continue;
    }
    const selfClosing = inside.endsWith('/');
    const body = selfClosing ? inside.slice(0, -1) : inside;
    const nameMatch = /^[^\s/]+/u.exec(body);
    const raw = nameMatch?.[0] ?? '';
    if (!NAME.test(raw)) throw invalid('nome_de_tag');
    if (stack.length === 0) {
      if (rootSeen) throw invalid('mais_de_uma_raiz');
      rootSeen = true;
    }
    const name = localName(raw);
    const path = [...(stack.length > 0 ? stack[stack.length - 1]!.element.path : []), name];
    const parent = stack.length > 0 ? stack[stack.length - 1]!.element.index : -1;
    const element: XmlElement = { name, path, attributes: parseAttributes(body.slice(raw.length)), text: '', index: elements.length, parent };
    elements.push(element);
    if (elements.length > 200_000) throw invalid('elementos_demais');
    if (selfClosing) {
      if (stack.length === 0) rootClosed = true;
    } else {
      stack.push({ raw, element });
    }
    index = gt + 1;
  }
  if (!rootSeen || !rootClosed || stack.length > 0) throw invalid('documento_incompleto');
  return elements;
}

function decode(body: Uint8Array): string {
  if (!(body instanceof Uint8Array) || body.byteLength === 0 || body.byteLength > MAX_FISCAL_XML_BYTES) throw invalid('tamanho');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw invalid('utf8');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.trimStart();
  // Recusa antes de ler: nenhum DOCTYPE/ENTITY em lugar nenhum do arquivo.
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) throw unsafe('doctype_ou_entity');
  if (!text.startsWith('<')) throw invalid('nao_e_xml');
  return text;
}

const clean = (value: string | undefined, pattern?: RegExp): string | null => {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || (pattern && !pattern.test(trimmed))) return null;
  return trimmed;
};

function keyFromId(value: string | undefined): string | null {
  const match = /^[A-Za-z]*([0-9][0-9A-Z]+)$/u.exec(value?.trim() ?? '');
  const candidate = match?.[1] ?? '';
  return KEY44.test(candidate) || KEY50.test(candidate) ? candidate : null;
}

function cnpjOf(element: XmlElement | undefined): string | null {
  if (!element) return null;
  const normalized = element.text.toUpperCase().replace(/[^0-9A-Z]/gu, '');
  return /^[0-9A-Z]{12}[0-9]{2}$/u.test(normalized) ? normalized : null;
}

/** Inspeciona o XML fiscal (até 1 MiB, sem entidades externas). Lança `FiscalArchiveError` (UNSAFE/INVALID). */
export function inspectFiscalXml(body: Uint8Array): FiscalXmlInspection {
  const text = decode(body);
  const elements = parse(text);
  const root = elements[0]!.name;
  const isEvent = /^(procEvento|evento|retEvento|envEvento)/iu.test(root);
  const first = (predicate: (element: XmlElement) => boolean) => elements.find(predicate);
  const inProof = (element: XmlElement) => (isEvent ? element.path.includes('retEvento') : element.path.includes('infProt'));

  const protocolKey = clean(first((element) => KEY_ELEMENTS.has(element.name) && (isEvent || inProof(element)))?.text, /^[0-9A-Z]{44,50}$/u);
  const idOf = (element: XmlElement) => element.attributes.Id ?? element.attributes.id;
  const idElement = isEvent ? undefined : first((element) => /^inf/iu.test(element.name) && keyFromId(idOf(element)) !== null);
  const idKey = idElement ? keyFromId(idOf(idElement)) : null;
  const anyKey = isEvent ? clean(first((element) => KEY_ELEMENTS.has(element.name))?.text, /^[0-9A-Z]{44,50}$/u) : null;
  const keyCandidate = protocolKey ?? anyKey;
  let accessKey: string | null;
  if (keyCandidate && idKey && keyCandidate !== idKey) accessKey = null;
  else accessKey = keyCandidate ?? idKey;
  if (accessKey && !KEY44.test(accessKey) && !KEY50.test(accessKey)) accessKey = null;

  let kind: FiscalXmlKind = isEvent ? 'evento' : ROOT_KINDS[root] ?? 'desconhecido';
  if (kind === 'nfe') {
    const model = clean(first((element) => element.name === 'mod')?.text) ?? (accessKey && KEY44.test(accessKey) ? accessKey.slice(20, 22) : null);
    if (model === '65') kind = 'nfce';
  }

  const emitter = cnpjOf(first((element) => /^cnpj$/iu.test(element.name) && element.path[element.path.length - 2] === 'emit'))
    ?? (kind === 'nfse' ? cnpjOf(first((element) => /^cnpj$/iu.test(element.name) && element.path.some((part) => /^prest/iu.test(part)))) : null)
    ?? (isEvent ? cnpjOf(first((element) => /^cnpj$/iu.test(element.name) && element.path[element.path.length - 2] === 'infEvento' && !element.path.includes('retEvento'))) : null);

  const proofText = (name: string, pattern: RegExp) => clean(first((element) => element.name === name && inProof(element))?.text, pattern);
  const tpAmb = proofText('tpAmb', /^[12]$/u) ?? clean(first((element) => element.name === 'tpAmb')?.text, /^[12]$/u);
  const sequenceText = clean(first((element) => element.name === 'nSeqEvento')?.text, /^\d{1,4}$/u);

  return {
    kind,
    accessKey,
    emitterCnpj: emitter,
    protocol: proofText('nProt', PROTOCOL),
    statusCode: proofText('cStat', /^\d{3}$/u),
    environment: tpAmb === '1' || tpAmb === '2' ? tpAmb : null,
    simulated: text.includes(SIMULATOR_XML_MARK) || text.includes(EMITTER_SIMULATION_MARK),
    number: kind === 'nfse' ? clean(first((element) => ['nNFSe', 'Numero', 'numero'].includes(element.name))?.text, /^.{1,20}$/u) : null,
    verificationCode: kind === 'nfse' ? clean(first((element) => /^codigoVerificacao$/iu.test(element.name))?.text, /^.{1,60}$/u) : null,
    eventType: isEvent ? clean(first((element) => element.name === 'tpEvento')?.text, /^\d{6}$/u) : null,
    eventSequence: isEvent && sequenceText ? Number.parseInt(sequenceText, 10) : null,
    eventRegisteredAt: isEvent ? proofText('dhRegEvento', /^.{10,40}$/u) : null,
  };
}

/**
 * FIX-O9 (item 1): árvore do XML fiscal para quem lê CONTEÚDO de fora (itens, duplicatas, totais da Reforma, devolução,
 * prova de evento devolvida pelo provedor). Mesmas defesas de `inspectFiscalXml`: até 1 MiB ANTES de interpretar, UTF-8
 * estrito, DOCTYPE/ENTITY/instrução de processamento recusados (`FISCAL_XML_UNSAFE`), uma raiz e tags balanceadas
 * (`FISCAL_XML_INVALID`). Comentário é ignorado (tag "falsa" dentro dele não vira elemento) e CDATA é texto. Nomes sem
 * prefixo de espaço de nomes.
 */
export interface FiscalXmlNode {
  readonly name: string;
  readonly path: readonly string[];
  readonly attributes: Readonly<Record<string, string>>;
  readonly text: string;
  readonly index: number;
  readonly parent: number;
}

export class FiscalXmlTree {
  private readonly childLists: ReadonlyArray<readonly FiscalXmlNode[]>;

  constructor(readonly nodes: readonly FiscalXmlNode[]) {
    const lists: FiscalXmlNode[][] = nodes.map(() => []);
    for (const node of nodes) if (node.parent >= 0) lists[node.parent]!.push(node);
    this.childLists = lists;
  }

  get root(): FiscalXmlNode {
    return this.nodes[0]!;
  }

  /** Filhos diretos (todos, ou só os de um nome). */
  children(node: FiscalXmlNode, name?: string): readonly FiscalXmlNode[] {
    const list = this.childLists[node.index] ?? [];
    return name === undefined ? list : list.filter((child) => child.name === name);
  }

  child(node: FiscalXmlNode | undefined, name: string): FiscalXmlNode | undefined {
    return node ? this.children(node, name)[0] : undefined;
  }

  /** Texto (sem espaços nas pontas) do primeiro filho direto com o nome; vazio ou ausente → `null`. */
  childText(node: FiscalXmlNode | undefined, name: string): string | null {
    const value = this.child(node, name)?.text.trim() ?? '';
    return value === '' ? null : value;
  }

  /** Descendentes (em ordem do documento) com o nome; inclui o próprio nó se ele tiver o nome. */
  descendants(node: FiscalXmlNode, name: string): FiscalXmlNode[] {
    const found: FiscalXmlNode[] = [];
    const depth = node.path.length;
    for (let index = node.index; index < this.nodes.length; index += 1) {
      const candidate = this.nodes[index]!;
      if (index > node.index && candidate.path.length <= depth) break;
      if (candidate.name === name) found.push(candidate);
    }
    return found;
  }

  descendant(node: FiscalXmlNode | undefined, name: string): FiscalXmlNode | undefined {
    return node ? this.descendants(node, name)[0] : undefined;
  }
}

/** Lê o XML fiscal em árvore (bytes ou texto). Lança `FiscalArchiveError` (`FISCAL_XML_UNSAFE`/`FISCAL_XML_INVALID`). */
export function parseFiscalXmlTree(body: Uint8Array | string): FiscalXmlTree {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return new FiscalXmlTree(parse(decode(bytes)));
}

/** Como `parseFiscalXmlTree`, mas XML inseguro, malformado ou grande demais → `null` (quem lê trata como "não lido"). */
export function tryParseFiscalXmlTree(body: Uint8Array | string): FiscalXmlTree | null {
  try {
    return parseFiscalXmlTree(body);
  } catch (error) {
    if (error instanceof FiscalArchiveError) return null;
    throw error;
  }
}

/** Raízes do XML da NF-e/NFC-e (com ou sem o protocolo) e do CT-e (normal, OS e Simplificado). */
export const NFE_XML_ROOTS: ReadonlySet<string> = new Set(['nfeProc', 'NFe']);
export const CTE_XML_ROOTS: ReadonlySet<string> = new Set(['cteProc', 'CTe', 'cteOSProc', 'CTeOS', 'cteSimpProc', 'CTeSimp']);
export const NFSE_XML_ROOTS: ReadonlySet<string> = new Set(['NFSe', 'CompNfse', 'Nfse']);

/** FIX-DS-B (item 3): o que prova a inutilização no XML (retInutNFe/procInutNFe, MOC 7.0 item 5.3, tabela 5-10). */
export interface FiscalVoidXmlInspection {
  /** Raiz `retInutNFe` ou `procInutNFe` (o pedido `inutNFe` sozinho não prova nada). */
  isVoid: boolean;
  protocol: string | null;
  statusCode: string | null;
  environment: '1' | '2' | null;
  simulated: boolean;
  emitterCnpj: string | null;
  model: string | null;
  series: string | null;
  from: number | null;
  to: number | null;
}

/** Inspeciona o XML da inutilização com as mesmas defesas de `inspectFiscalXml` (lê só o retorno `retInutNFe`). */
export function inspectVoidXml(body: Uint8Array): FiscalVoidXmlInspection {
  const text = decode(body);
  const elements = parse(text);
  const root = elements[0]!.name;
  const isVoid = root === 'retInutNFe' || root === 'procInutNFe';
  // O caminho de cada elemento inclui ele mesmo e os ancestrais: tudo dentro do retorno da autoridade.
  const inReturn = (element: XmlElement) => element.path.includes('retInutNFe');
  const value = (name: string, pattern: RegExp) => clean(elements.find((element) => element.name === name && inReturn(element))?.text, pattern);
  const number = (name: string) => {
    const found = value(name, /^[1-9][0-9]{0,8}$/u);
    return found === null ? null : Number(found);
  };
  const tpAmb = value('tpAmb', /^[12]$/u);
  return {
    isVoid,
    protocol: value('nProt', /^[0-9]{15}$/u),
    statusCode: value('cStat', /^\d{3}$/u),
    environment: tpAmb === '1' || tpAmb === '2' ? tpAmb : null,
    simulated: text.includes(SIMULATOR_XML_MARK) || text.includes(EMITTER_SIMULATION_MARK),
    emitterCnpj: cnpjOf(elements.find((element) => /^cnpj$/iu.test(element.name) && inReturn(element))),
    model: value('mod', /^(55|65)$/u),
    series: value('serie', /^(0|[1-9][0-9]{0,2})$/u),
    from: number('nNFIni'),
    to: number('nNFFin'),
  };
}
