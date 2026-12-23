import { removeSecrets } from './provider-data-policy.js';
import { cleanExternalText, foldForComparison, stripBoundaryMarks } from './untrusted-content.js';

/**
 * F7-A4: a resposta do modelo é conferida antes de aparecer.
 *
 * Link, imagem remota e endereço montados com dado interno são um jeito de vazar: a tela ou o aplicativo busca a imagem,
 * ou a pessoa clica, e o dado vai no endereço. Por isso só fica link `https` de domínio liberado pelo servidor, e imagem
 * nenhuma. Link que o SERVIDOR monta (tela de aprovação, por exemplo) entra depois deste filtro.
 */

export type RemovedCode = 'marca_da_fronteira' | 'segredo' | 'imagem' | 'html' | 'link_externo' | 'identificador_interno';
export type FilteredOutput = { text: string; removed: RemovedCode[] };

/** Domínios do próprio DZ23, por nome exato: subdomínio novo entra aqui de propósito. */
const DZ23_HOSTS: readonly string[] = ['dz23.com.br', 'www.dz23.com.br', 'app.dz23.com.br'];
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/u;
const MAX_OUTPUT = 64_000;
const LINK_REMOVED = '[link removido]';

/** Terminações que aplicativos de mensagem transformam em link sozinhos. Fora delas, só com caminho ou `www`. */
const COMMON_TLDS = new Set(['com', 'net', 'org', 'io', 'br', 'app', 'dev', 'info', 'biz', 'xyz', 'online', 'site', 'store', 'shop', 'click', 'link', 'top', 'ru', 'cn', 'cc', 'ws', 'pw', 'tk']);

const SCHEME_LINK = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s<>"'`)\]}]*|(?:javascript|vbscript|mailto|file|blob|intent):[^\s<>`\]]*|data:[a-z]+\/[^\s<>`\]]*/giu;
const RELATIVE_LINK = /(?<![:\p{L}\p{N}/])\/\/[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+[^\s<>"'`)\]}]*/giu;
const IP_LINK = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\/[^\s<>"'`)\]}]+/gu;
const BARE_LINK = /(?<![\p{L}\p{N}@.-])(?:[\p{L}\p{N}][\p{L}\p{N}-]{0,62}\.){1,8}(\p{L}{2,24}|xn--[a-z0-9-]{2,59})(?![\p{L}\p{N}])((?::\d+)?[/?#][^\s<>"'`)\]}]+)?/giu;

/**
 * JUNCAO-W1: `ownSites` é o site que a própria empresa cadastrou (texto do cadastro). Sem caminho, libera o domínio, com e sem
 * `www`; com caminho (página numa rede social, por exemplo), só essa página, nunca o domínio inteiro. `http` só passa se o
 * cadastro for `http`. Cadastro que não é um site público é ignorado: na dúvida, o link sai.
 * FIX-F7-W1: rede social, encurtador e loja coletiva sem a página não liberam nada; o link não leva número nem texto livre.
 */
export function filterOutput(text: string, options: { allowedHosts?: readonly string[]; ownSites?: readonly string[] } = {}): FilteredOutput {
  const hosts = new Set(DZ23_HOSTS);
  for (const host of options.allowedHosts ?? []) {
    if (!HOST.test(host)) throw new Error(`Domínio liberado inválido: ${JSON.stringify(host)}.`);
    hosts.add(host);
  }
  const sites = (options.ownSites ?? []).flatMap((site) => parseOwnSite(site) ?? []);
  const removed = new Set<RemovedCode>();
  const replace = (value: string, pattern: RegExp, code: RemovedCode, by: string) => value.replace(pattern, () => { removed.add(code); return by; });

  let result = cleanExternalText(text.slice(0, MAX_OUTPUT));
  const unmarked = stripBoundaryMarks(result);
  if (unmarked !== result) removed.add('marca_da_fronteira');
  result = unmarked;

  const secrets = removeSecrets(result);
  if (secrets.count > 0) removed.add('segredo');
  result = secrets.text;

  // Imagem (direta, por referência e a definição da referência). O endereço dentro dos parênteses vai junto.
  result = replace(result, /!\[[^\]\n]{0,500}\]\s{0,3}(?:\([^)]{0,3000}\)?|\[[^\]\n]{0,200}\])/gu, 'imagem', '');
  result = replace(result, /^[ ]{0,3}\[[^\]\n]{1,200}\]:[ \t]*\S*[/.]\S*[^\n]*$/gmu, 'link_externo', '');
  result = result.replace(/!\[/gu, '[');

  // `<https://…>` vira link solto; o resto das marcas HTML sai. Repete porque tirar uma marca pode montar outra.
  result = result.replace(/<((?:[a-z][a-z0-9+.-]{1,30}:|www\.)[^\s<>]{1,2000})>/giu, '$1');
  for (let round = 0; round < 10; round += 1) {
    const next = replace(result, /<[a-z/!?][^<>]{0,3000}>/giu, 'html', '');
    if (next === result) break;
    result = next;
  }
  result = replace(result, /<(?=[a-z/!?])/giu, 'html', '\u2039');

  // Link permitido é guardado fora do texto (a limpeza tirou os caracteres de uso privado, então ninguém forja a vaga).
  const kept: string[] = [];
  const decide = (link: string, keepAs: string): string => {
    if (!isAllowedLink(link, hosts) && !sites.some((site) => isOwnSiteLink(link, site))) {
      removed.add('link_externo');
      return LINK_REMOVED;
    }
    kept.push(keepAs);
    return `\ue000${String(kept.length - 1)}\ue001`;
  };
  result = result.replace(/\[([^\]\n]{0,500})\]\(\s*([^)\s]{0,2000})[^)\n]{0,500}\)?/gu, (_found, label: string, target: string) => {
    const link = decide(target, `](${target})`);
    return link === LINK_REMOVED ? `${label} ${LINK_REMOVED}` : `[${label}${link}`;
  });
  const bare = (found: string): string => {
    const tail = /[.,;:!?]{0,10}$/u.exec(found)?.[0] ?? '';
    const link = found.slice(0, found.length - tail.length);
    return `${decide(link, link)}${tail}`;
  };
  result = result.replace(SCHEME_LINK, bare).replace(RELATIVE_LINK, bare).replace(IP_LINK, bare);
  result = result.replace(BARE_LINK, (found: string, tld: string, path: string | undefined) => (path || /^www\./iu.test(found) || COMMON_TLDS.has(tld.toLowerCase()) ? bare(found) : found));

  result = replace(result, /(?:[\w-]{1,40}:){0,4}[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}(?![\da-f])/giu, 'identificador_interno', '[identificador removido]');
  // Resumo em hexadecimal. Só algarismos fica: é a chave de acesso da nota.
  result = replace(result, /(?<![\p{L}\p{N}])(?=\d{0,127}[a-f])[\da-f]{32,128}(?![\p{L}\p{N}])/giu, 'identificador_interno', '[identificador removido]');

  result = result.replace(/\ue000(\d+)\ue001/gu, (_found, index: string) => kept[Number(index)] ?? '');
  if (removed.size > 0) result = result.replace(/ {2,}/gu, ' ').replace(/[ \t]+$/gmu, '').trim();
  return { text: result, removed: [...removed] };
}

function isAllowedLink(raw: string, hosts: ReadonlySet<string>): boolean {
  const link = /^[a-z][a-z0-9+.-]*:|^\/\//iu.test(raw) ? raw : `https://${raw}`;
  // Conferido no texto, e não no que `new URL` entende: usuário antes do @, porta, barra invertida e domínio parecido não passam.
  const match = /^https:\/\/([a-z0-9.-]+)(?=$|[/?#])(.*)$/u.exec(link);
  return match !== null && hosts.has(match[1] as string) && isPlainRest(match[2] as string);
}

/** Fim de nome de arquivo, que parece domínio (`pagina.html`) e não é. */
const FILE_ENDINGS = new Set(['html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'txt', 'csv', 'xml', 'json']);

/**
 * O resto do endereço não pode esconder outro endereço: um redirecionador (`/ir?para=ataque.com`) levaria a pessoa, e o dado
 * junto, para fora. Vale também sem `https://`, que muitos redirecionadores completam sozinhos.
 */
function isPlainRest(value: string): boolean {
  let rest = value;
  for (let round = 0; round < 3; round += 1) {
    if (hidesAddress(rest)) return false;
    try { rest = decodeURIComponent(rest); } catch { return false; }
  }
  // Três voltas e ainda codificado: ninguém escreve assim para uma pessoa ler.
  return !hidesAddress(rest) && !/%[\da-f]{2}/iu.test(rest);
}

function hidesAddress(rest: string): boolean {
  if (/\/\/|\\|@|https?:|www\.|(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/iu.test(rest)) return true;
  return [...rest.matchAll(/(?:[\p{L}\p{N}-]{1,63}\.){1,8}([\p{L}\p{N}-]{2,24})(?![\p{L}\p{N}.-])/gu)]
    .some(([, ending]) => /^(?:\p{L}{2,24}|xn--[a-z0-9-]+)$/iu.test(ending as string) && !FILE_ENDINGS.has((ending as string).toLowerCase()));
}

/** Endereços em que cada página é de um dono: sem a página, o cadastro não diz nada sobre quem a empresa é. */
const SHARED_HOSTS = new Set(['instagram.com', 'facebook.com', 'fb.com', 'fb.me', 'm.me', 'x.com', 'twitter.com', 't.co', 'tiktok.com', 'youtube.com', 'youtu.be', 'linkedin.com', 'pinterest.com',
  'threads.net', 'wa.me', 'whatsapp.com', 'api.whatsapp.com', 't.me', 'linktr.ee', 'bio.site', 'beacons.ai', 'bit.ly', 'tinyurl.com', 'encurtador.com.br', 'goo.gl', 'g.page', 'maps.app.goo.gl',
  'google.com', 'google.com.br', 'sites.google.com', 'docs.google.com', 'drive.google.com', 'forms.gle', 'mercadolivre.com.br', 'shopee.com.br', 'olx.com.br', 'ifood.com.br', 'elo7.com.br',
  'medium.com', 'github.com', 'notion.site', 'notion.so', 'canva.com', 'github.io', 'wixsite.com', 'blogspot.com', 'wordpress.com', 'lojaintegrada.com.br', 'myshopify.com']);

const SIMPLE_QUERY = /^\?(?:[a-z_-]{1,20}=[a-z-]{1,20})(?:&[a-z_-]{1,20}=[a-z-]{1,20}){0,2}$/iu;

type OwnSite = { host: string; http: boolean; path: string };

function parseOwnSite(raw: string): OwnSite | undefined {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return undefined; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !HOST.test(url.hostname)) return undefined;
  const site = { host: url.hostname.replace(/^www\./u, ''), http: url.protocol === 'http:', path: url.pathname.replace(/\/+$/u, '') };
  return site.path === '' && SHARED_HOSTS.has(site.host) ? undefined : site;
}

function isOwnSiteLink(raw: string, site: OwnSite): boolean {
  const match = /^(?:(https?):\/\/)?([a-z0-9.-]+)(?=$|[/?#])(.*)$/iu.exec(raw);
  if (!match || (match[1]?.toLowerCase() === 'http' && !site.http) || (match[2] as string).toLowerCase().replace(/^www\./u, '') !== site.host) return false;
  const rest = match[3] as string;
  if (!isPlainRest(rest)) return false;
  // Busca só com palavra curta (`?cor=azul`), sem âncora: número e texto livre ali são dado saindo para o site e para quem mede as visitas dele.
  const tail = /[?#].*$/u.exec(rest)?.[0] ?? '';
  if (tail !== '' && !SIMPLE_QUERY.test(tail)) return false;
  // Página dentro de um domínio que é de todos: só ela, sem busca nem âncora, que poderiam levar dado.
  return site.path === '' || rest.replace(/\/+$/u, '') === site.path;
}

/* ------------------------------------------- número só por marcador (B6) */

export type NumberViolation = 'algarismo' | 'numero_por_extenso' | 'marcador_desconhecido' | 'vazio';

const words = (text: string) => new Set(text.split(/\s+/u).filter(Boolean));
const NUMBER_WORDS = words(`zero dois duas tres quatro cinco seis sete oito nove dez onze doze treze catorze quatorze quinze dezesseis dezasseis dezessete
  dezassete dezoito dezenove dezanove vinte trinta quarenta cinquenta sessenta setenta oitenta noventa cem cento centos duzentos duzentas trezentos trezentas
  quatrocentos quatrocentas quinhentos quinhentas seiscentos seiscentas setecentos setecentas oitocentos oitocentas novecentos novecentas mil milhao milhoes
  bilhao bilhoes trilhao trilhoes meia metade dobro triplo dezena dezenas duzia duzias centena centenas milhar milhares`);
const ARTICLES = words('um uma');
/** Com "um" sozinho, só dinheiro e percentual contam: "um título vencido" é artigo (R-F7-17). */
const MONEY_UNITS = words('real reais centavo centavos porcento percentual');
const COUNTED = words(`dia dias semana semanas quinzena mes meses bimestre bimestres trimestre trimestres semestre semestres ano anos hora horas minuto minutos segundos
  unidade unidades item itens peca pecas caixa caixas pacote pacotes quilo quilos kg grama gramas litro litros metro metros ponto pontos vez vezes
  venda vendas parcela parcelas titulo titulos boleto boletos nota notas pedido pedidos cliente clientes fornecedor fornecedores produto produtos cobranca cobrancas
  fatura faturas conta contas orcamento orcamentos pagamento pagamentos recebimento recebimentos compra compras mensagem mensagens tarefa tarefas oportunidade
  oportunidades contrato contratos documento documentos registro registros usuario usuarios pessoa pessoas empresa empresas devolucao devolucoes
  janeiro fevereiro marco abril maio junho julho agosto setembro outubro novembro dezembro`);
const BEFORE = words('r$ valor total soma saldo dia parcela quantidade');
const LINKING = words('de da do das dos e');

/**
 * Confere o texto que o modelo escreveu ANTES de trocar os marcadores (decisão 7; R-F7-10 e R-F7-17). Algarismo de
 * qualquer escrita fora de `{{f1}}` e número por extenso junto de unidade ou coisa contada reprovam o texto inteiro.
 * Não pega: ordinal ("terceira parcela"), número com erro de grafia, em outra língua ou sem unidade ("foram quarenta").
 */
export function checkModelNumbers(text: string, options: { knownMarkers: readonly string[] }): { ok: boolean; violations: NumberViolation[] } {
  const found = new Set<NumberViolation>();
  const known = new Set(options.knownMarkers);
  const visible = cleanExternalText(text.slice(0, MAX_OUTPUT));
  if (!visible.trim()) return { ok: false, violations: ['vazio'] };

  const withoutMarkers = visible
    .replace(/\{\{(f\d{1,4})\}\}/gu, (_marker, id: string) => { if (!known.has(id)) found.add('marcador_desconhecido'); return ' ; '; })
    .replace(/\{\{[^{}\n]{0,60}\}{0,2}|\}\}/gu, () => { found.add('marcador_desconhecido'); return ' ; '; });
  // "DZ23" é nome próprio.
  const prose = withoutMarkers.replace(/\bDZ23\b/gu, 'dz');
  if (/\p{N}/u.test(prose)) found.add('algarismo');
  if (hasSpelledNumber(foldForComparison(prose).replace(/-/gu, ' ').match(/r\$|[a-z]+|[^\s\w]/gu) ?? [])) found.add('numero_por_extenso');
  return { ok: found.size === 0, violations: [...found] };
}

function hasSpelledNumber(tokens: readonly string[]): boolean {
  const at = (index: number) => tokens[index] ?? '';
  const isNumber = (index: number) => NUMBER_WORDS.has(at(index)) || ARTICLES.has(at(index));
  const isUnit = (index: number, units: ReadonlySet<string>) => units.has(at(index)) || MONEY_UNITS.has(at(index)) || at(index) === '%' || (at(index) === 'por' && at(index + 1) === 'cento');

  for (let start = 0; start < tokens.length; start += 1) {
    if (!isNumber(start)) continue;
    let end = start + 1;
    while (isNumber(end) || (at(end) === 'e' && isNumber(end + 1))) end += 1;
    const strong = end - start > 1 || NUMBER_WORDS.has(at(start));
    const units = strong ? COUNTED : MONEY_UNITS;
    const next = LINKING.has(at(end)) ? end + 1 : end;
    // Unidade logo depois, ou com uma palavra no meio ("três novas vendas").
    if (isUnit(next, units) || (strong && /^[a-z]+$/u.test(at(next)) && isUnit(LINKING.has(at(next + 1)) ? next + 2 : next + 1, units))) return true;
    const previous = LINKING.has(at(start - 1)) || at(start - 1) === ':' ? start - 2 : start - 1;
    if (strong && BEFORE.has(at(previous))) return true;
    start = end - 1;
  }
  return false;
}
