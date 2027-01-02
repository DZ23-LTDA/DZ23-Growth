/**
 * R27-B0 (R-27-20): o contrato PÚBLICO do `open_notas_br` guardado no DZ23 e a conferência contra ele.
 *
 * `openapi.json.gz` é o arquivo que o emissor publica, sem alteração (commit e sha256 em `contrato.json`). O simulador usa
 * esta conferência para recusar o que o emissor de verdade recusa, e os testes para conferir todo corpo que o DZ23 manda e
 * toda resposta que ele lê. Só o necessário do JSON Schema que o arquivo usa; esquema com palavra desconhecida falha alto.
 *
 * Pedido: campo desconhecido é recusado onde o esquema diz `additionalProperties: false` (todos os corpos de entrada).
 * Resposta: campo fora do esquema também é problema, mesmo que o esquema deixe aberto: um simulador que responde mais do que
 * o emissor esconde defeito do leitor.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export interface ProblemaDeContrato { loc: Array<string | number>; msg: string; type: string }

interface Esquema {
  $ref?: string; type?: string; properties?: Record<string, Esquema>; required?: string[]; additionalProperties?: boolean | Esquema;
  items?: Esquema; anyOf?: Esquema[]; oneOf?: Esquema[]; allOf?: Esquema[]; enum?: unknown[]; const?: unknown; pattern?: string; format?: string;
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number; multipleOf?: number;
  minItems?: number; maxItems?: number; discriminator?: { propertyName: string; mapping?: Record<string, string> };
  [outra: string]: unknown;
}
interface Operacao {
  requestBody?: { required?: boolean; content?: Record<string, { schema?: Esquema }> };
  responses: Record<string, { content?: Record<string, { schema?: Esquema }> }>;
}
interface Contrato { paths: Record<string, Record<string, Operacao>>; components: { schemas: Record<string, Esquema> } }

/** Ao lado deste arquivo; compilado (`dist/`, usado pelo e2e), o `tsc` não copia os dados e eles são lidos da fonte. */
const PASTA = [new URL('./', import.meta.url), new URL('../../../../../scripts/simuladores/open-notas/contrato/', import.meta.url)]
  .find((pasta) => existsSync(new URL('contrato.json', pasta))) ?? new URL('./', import.meta.url);

export const CONTRATO_FIXADO = JSON.parse(readFileSync(new URL('contrato.json', PASTA), 'utf8')) as { commit: string; sha256: string; bytes: number };

let aberto: Contrato | undefined;
/** O contrato aberto; o hash é conferido na leitura (arquivo trocado sem atualizar `contrato.json` não vale). */
export function contratoPublicado(): Contrato {
  if (aberto) return aberto;
  const bytes = gunzipSync(readFileSync(new URL('openapi.json.gz', PASTA)));
  if (createHash('sha256').update(bytes).digest('hex') !== CONTRATO_FIXADO.sha256) throw new Error('OPEN_NOTAS_CONTRATO_HASH_DIVERGENTE');
  aberto = JSON.parse(bytes.toString('utf8')) as Contrato;
  return aberto;
}

const ANOTACOES: ReadonlySet<string> = new Set(['title', 'description', 'default', 'examples', 'example', 'deprecated', 'writeOnly', 'readOnly']);
const CONHECIDAS: ReadonlySet<string> = new Set([
  '$ref', 'type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'oneOf', 'allOf', 'enum', 'const', 'pattern', 'format', 'minLength',
  'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'discriminator',
]);
const FORMATOS: Readonly<Record<string, RegExp>> = {
  'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/u,
  date: /^\d{4}-\d{2}-\d{2}$/u,
  uuid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu,
};

const eObjeto = (valor: unknown): valor is Record<string, unknown> => typeof valor === 'object' && valor !== null && !Array.isArray(valor);
const tipoDe = (valor: unknown): string => (valor === null ? 'null' : Array.isArray(valor) ? 'array' : Number.isInteger(valor) ? 'integer' : typeof valor);

const padroes = new Map<string, RegExp>();
function padrao(texto: string): RegExp {
  let pronto = padroes.get(texto);
  if (!pronto) {
    pronto = new RegExp(texto, 'u');
    padroes.set(texto, pronto);
  }
  return pronto;
}

function resolver(esquema: Esquema): Esquema {
  if (!esquema.$ref) return esquema;
  const nome = esquema.$ref.replace('#/components/schemas/', '');
  const achado = contratoPublicado().components.schemas[nome];
  if (!achado) throw new Error(`OPEN_NOTAS_CONTRATO_ESQUEMA_AUSENTE:${nome}`);
  return resolver(achado);
}

function escolher(opcoes: readonly Esquema[], esquema: Esquema, valor: unknown, loc: ProblemaDeContrato['loc'], estrito: boolean): ProblemaDeContrato[] {
  const chave = esquema.discriminator?.propertyName;
  if (chave && eObjeto(valor)) {
    const alvo = esquema.discriminator?.mapping?.[String(valor[chave])];
    if (!alvo) return [{ loc: [...loc, chave], msg: 'valor fora das opções do contrato', type: 'union_tag_invalid' }];
    return conferirEsquema({ $ref: alvo }, valor, loc, estrito);
  }
  let menores: ProblemaDeContrato[] | null = null;
  for (const opcao of opcoes) {
    const problemas = conferirEsquema(opcao, valor, loc, estrito);
    if (problemas.length === 0) return [];
    // O ramo que mais entende o valor (o de mesmo tipo) explica melhor o erro.
    const mesmoTipo = resolver(opcao).type === tipoDe(valor);
    if (menores === null || (mesmoTipo && problemas.length <= menores.length)) menores = problemas;
  }
  return menores ?? [];
}

/** Problemas do valor contra o esquema; lista vazia = conforme. `estrito`: campo fora do esquema é problema mesmo se aberto. */
export function conferirEsquema(bruto: Esquema, valor: unknown, loc: ProblemaDeContrato['loc'] = [], estrito = false): ProblemaDeContrato[] {
  const esquema = resolver(bruto);
  for (const palavra of Object.keys(esquema)) if (!CONHECIDAS.has(palavra) && !ANOTACOES.has(palavra)) throw new Error(`OPEN_NOTAS_CONTRATO_PALAVRA_DESCONHECIDA:${palavra}`);
  const problema = (msg: string, type: string, onde = loc): ProblemaDeContrato => ({ loc: onde, msg, type });
  if (esquema.allOf) return esquema.allOf.flatMap((parte) => conferirEsquema(parte, valor, loc, estrito));
  const opcoes = esquema.anyOf ?? esquema.oneOf;
  if (opcoes) return escolher(opcoes, esquema, valor, loc, estrito);
  if (esquema.const !== undefined && valor !== esquema.const) return [problema(`deve ser ${JSON.stringify(esquema.const)}`, 'literal_error')];
  if (esquema.enum && !esquema.enum.includes(valor)) return [problema(`deve ser um de ${esquema.enum.join(', ')}`, 'literal_error')];

  const tipo = tipoDe(valor);
  if (esquema.type && esquema.type !== tipo && !(esquema.type === 'number' && tipo === 'integer')) return [problema(`deve ser ${esquema.type}`, `${esquema.type}_type`)];

  if (typeof valor === 'string') {
    if (esquema.minLength !== undefined && valor.length < esquema.minLength) return [problema(`mínimo de ${esquema.minLength} caracteres`, 'string_too_short')];
    if (esquema.maxLength !== undefined && valor.length > esquema.maxLength) return [problema(`máximo de ${esquema.maxLength} caracteres`, 'string_too_long')];
    if (esquema.pattern !== undefined && !padrao(esquema.pattern).test(valor)) return [problema('fora do formato do contrato', 'string_pattern_mismatch')];
    if (esquema.format !== undefined && FORMATOS[esquema.format] && !FORMATOS[esquema.format]!.test(valor)) return [problema(`deve ser ${esquema.format}`, 'format')];
    return [];
  }
  if (typeof valor === 'number') {
    if (esquema.minimum !== undefined && valor < esquema.minimum) return [problema(`mínimo ${esquema.minimum}`, 'greater_than_equal')];
    if (esquema.multipleOf !== undefined && valor % esquema.multipleOf !== 0) return [problema(`múltiplo de ${esquema.multipleOf}`, 'multiple_of')];
    if (esquema.maximum !== undefined && valor > esquema.maximum) return [problema(`máximo ${esquema.maximum}`, 'less_than_equal')];
    if (esquema.exclusiveMinimum !== undefined && valor <= esquema.exclusiveMinimum) return [problema(`maior que ${esquema.exclusiveMinimum}`, 'greater_than')];
    if (esquema.exclusiveMaximum !== undefined && valor >= esquema.exclusiveMaximum) return [problema(`menor que ${esquema.exclusiveMaximum}`, 'less_than')];
    return [];
  }
  if (Array.isArray(valor)) {
    if (esquema.minItems !== undefined && valor.length < esquema.minItems) return [problema(`mínimo de ${esquema.minItems} itens`, 'too_short')];
    if (esquema.maxItems !== undefined && valor.length > esquema.maxItems) return [problema(`máximo de ${esquema.maxItems} itens`, 'too_long')];
    return esquema.items ? valor.flatMap((item, indice) => conferirEsquema(esquema.items!, item, [...loc, indice], estrito)) : [];
  }
  if (eObjeto(valor)) {
    const problemas = (esquema.required ?? []).filter((campo) => !Object.hasOwn(valor, campo)).map((campo) => problema('Field required', 'missing', [...loc, campo]));
    for (const [campo, item] of Object.entries(valor)) {
      const filho = esquema.properties?.[campo];
      if (filho) problemas.push(...conferirEsquema(filho, item, [...loc, campo], estrito));
      else if (typeof esquema.additionalProperties === 'object') problemas.push(...conferirEsquema(esquema.additionalProperties, item, [...loc, campo], estrito));
      else if (esquema.additionalProperties === false || (estrito && esquema.properties && esquema.additionalProperties !== true)) {
        problemas.push(problema('Extra inputs are not permitted', 'extra_forbidden', [...loc, campo]));
      }
    }
    return problemas;
  }
  return [];
}

export interface RotaDoContrato { rota: string; operacao: Operacao }

/** Rota do contrato que atende o caminho (a rota própria do modelo vale antes da genérica `{modelo}`). */
export function rotaDoContrato(metodo: string, caminho: string): RotaDoContrato | null {
  const partes = caminho.split('/');
  let melhor: { rota: string; fixas: number; operacao: Operacao } | null = null;
  for (const [rota, metodos] of Object.entries(contratoPublicado().paths)) {
    const operacao = metodos[metodo.toLowerCase()];
    if (!operacao) continue;
    const molde = rota.split('/');
    if (molde.length !== partes.length || !molde.every((parte, indice) => parte.startsWith('{') || parte === partes[indice])) continue;
    const fixas = molde.filter((parte) => !parte.startsWith('{')).length;
    if (!melhor || fixas > melhor.fixas) melhor = { rota, fixas, operacao };
  }
  return melhor ? { rota: melhor.rota, operacao: melhor.operacao } : null;
}

/** Problemas do corpo que vai ao emissor, no formato que ele responde (`loc` começa em `body`). */
export function problemasDoPedido(metodo: string, caminho: string, corpo: unknown): ProblemaDeContrato[] {
  const achada = rotaDoContrato(metodo, caminho);
  if (!achada) return [{ loc: [caminho], msg: 'rota fora do contrato publicado', type: 'rota_inexistente' }];
  const esquema = achada.operacao.requestBody?.content?.['application/json']?.schema;
  if (!esquema) return corpo === undefined || corpo === null ? [] : [{ loc: ['body'], msg: 'a rota não recebe corpo', type: 'extra_forbidden' }];
  if (corpo === undefined || corpo === null) return achada.operacao.requestBody?.required ? [{ loc: ['body'], msg: 'Field required', type: 'missing' }] : [];
  return conferirEsquema(esquema, corpo, ['body']);
}

/** Problemas de uma resposta 2xx em JSON; 200 e 201 da emissão têm o mesmo corpo, e o contrato só descreve um deles. */
export function problemasDaResposta(metodo: string, caminho: string, status: number, corpo: unknown): ProblemaDeContrato[] {
  const achada = rotaDoContrato(metodo, caminho);
  if (!achada) return [{ loc: [caminho], msg: 'rota fora do contrato publicado', type: 'rota_inexistente' }];
  const { responses } = achada.operacao;
  if (!responses[String(status)]) return [{ loc: ['status'], msg: `o contrato não responde ${status} nesta rota`, type: 'status_inexistente' }];
  const esquema = [String(status), '201', '200'].map((codigo) => responses[codigo]?.content?.['application/json']?.schema).find((item) => item && Object.keys(item).length > 0);
  return esquema ? conferirEsquema(esquema, corpo, ['response'], true) : [];
}
