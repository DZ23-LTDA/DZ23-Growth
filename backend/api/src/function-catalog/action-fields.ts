/**
 * F7-FIX-K4 (achado 1): todo campo que a rota da ação aceita é declarado na ficha, e tudo o que foi enviado aparece no resumo que a pessoa confirma.
 *
 * A garantia é do servidor. A lista de campos sai do MESMO esquema que a rota confere: campo sem declaração, sobrando ou declarado com o tipo errado
 * derruba a ficha (`fieldProblems`: o catálogo não sobe, e o preparo recusa). O texto dos campos também é escrito aqui, e não na ficha. Dinheiro,
 * quantidade e percentual enviados têm de mudar o valor que conta no limite, e para o lado certo (`unmeasuredField`), ou a ficha escreve por que não mudam.
 */
import { sql } from 'drizzle-orm';

import { cleanText, quoted, wordsOf } from './preview-text.js';
import { canonicalJson, isRecord, toContractSchema, variantsOf } from './json-schema.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { ActionField, ActionFields, FunctionCard } from './types.js';

type FieldCard = Pick<FunctionCard, 'route' | 'fields' | 'records' | 'createsOnly' | 'alsoUpdates' | 'sendsOut' | 'writesOnce' | 'releaseAfterWrite' | 'version' | 'outcome' | 'input' | 'preview' | 'retry' | 'fromBefore' | 'amountCents'>;

const MAX_DEPTH = 8;
/** O resumo inteiro precisa caber na tela e ser lido: pedido maior do que isto se faz na tela do DZ23. */
const MAX_DETAILS = 3_000;
const MAX_TEXT = 200;
const MONEY: ReadonlySet<string> = new Set([
  'amount', 'amounts', 'price', 'prices', 'total', 'totals', 'subtotal', 'fee', 'fees', 'fine', 'interest', 'discount', 'surcharge', 'cost', 'costs', 'balance', 'paid', 'due', 'sum', 'money', 'limit', 'cents',
  'valor', 'valores', 'preco', 'precos', 'juros', 'multa', 'desconto', 'abatimento', 'taxa', 'tarifa', 'custo', 'saldo', 'pago', 'soma', 'montante', 'quantia', 'dinheiro', 'limite', 'centavos',
  'fare', 'salary', 'wage', 'wages', 'rent', 'tuition', 'commission', 'commissions', 'bonus', 'tax', 'taxes', 'refund', 'debt', 'revenue', 'expense', 'expenses', 'budget', 'deduction', 'deductions', 'rebate', 'retention', 'withholding', 'freight',
  'honorario', 'honorarios', 'mensalidade', 'mensalidades', 'anuidade', 'anuidades', 'semestralidade', 'diaria', 'diarias', 'aluguel', 'alugueis', 'salario', 'salarios', 'remuneracao', 'prestacao', 'prestacoes', 'comissao', 'comissoes', 'gratificacao',
  'gorjeta', 'premio', 'premios', 'adiantamento', 'reembolso', 'estorno', 'saque', 'divida', 'dividas', 'despesa', 'despesas', 'faturamento', 'verba', 'provento', 'proventos', 'encargo', 'encargos', 'imposto', 'impostos', 'tributo', 'tributos', 'deducao',
  'deducoes', 'retencao', 'retencoes', 'acrescimo', 'acrescimos', 'descontos', 'abatimentos', 'taxas', 'tarifas', 'custos', 'custas', 'frete', 'fretes', 'gorjetas', 'adiantamentos', 'reembolsos', 'estornos', 'saques', 'verbas', 'mora', 'quantias', 'saldos',
]);
/** O nome fala do valor, mas o campo não é ele: 'discountType', 'paidOn', 'tipoDesconto'. */
const ABOUT_MONEY_LAST: ReadonlySet<string> = new Set(['type', 'mode', 'kind', 'name', 'reason', 'method', 'status', 'code', 'id', 'ids', 'on', 'at', 'by', 'date', 'until', 'from', 'day', 'notes', 'note', 'description', 'label', 'currency', 'tipo', 'modo', 'nome', 'motivo', 'metodo', 'forma', 'situacao', 'codigo', 'data', 'dia', 'em', 'por', 'ate', 'descricao', 'moeda']);
const ABOUT_MONEY_FIRST: ReadonlySet<string> = new Set(['tipo', 'modo', 'nome', 'motivo', 'metodo', 'forma', 'situacao', 'codigo', 'data', 'dia', 'descricao', 'moeda']);
const LOWERS: ReadonlySet<string> = new Set(['discount', 'discounts', 'deduction', 'deductions', 'rebate', 'retention', 'withheld', 'withholding', 'desconto', 'descontos', 'abatimento', 'abatimentos', 'deducao', 'deducoes', 'retencao', 'retencoes', 'retido']);
const soundsLikeMoney = (path: string): boolean => {
  const words = wordsOf(lastName(path));
  return words.some((word) => MONEY.has(word)) && !ABOUT_MONEY_LAST.has(words.at(-1)!) && !ABOUT_MONEY_FIRST.has(words[0]!);
};
const NUMBERS: ReadonlySet<ActionField['as']> = new Set(['centavos', 'percentual', 'quantidade']);

/** Cada campo final do esquema, pelo caminho (`installments[].amountCents`), com os tipos que aceita. `aberto` = o esquema não explica o que cabe. */
function leavesOf(schema: unknown, path: string, found: Map<string, Set<string>>, depth = 0): Map<string, Set<string>> {
  const add = (kind: string): void => { found.set(path, (found.get(path) ?? new Set()).add(kind)); };
  if (!isRecord(schema) || depth > MAX_DEPTH || schema.$ref !== undefined) { add('aberto'); return found; }
  const variants = variantsOf(schema);
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const inside = (name: string): string => (path === '' ? name : `${path}.${name}`);
  for (const variant of variants) leavesOf(variant, path, found, depth + 1);
  for (const [name, item] of Object.entries(properties)) leavesOf(item, inside(name), found, depth + 1);
  if (schema.type === 'array' || schema.items !== undefined) { leavesOf(schema.items, `${path}[]`, found, depth + 1); return found; }
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) leavesOf(true, inside('*'), found, depth + 1);
  else if (schema.type === 'object' && Object.keys(properties).length === 0 && variants.length === 0 && path !== '') add('aberto');
  if (typeof schema.type === 'string' && schema.type !== 'object') add(schema.type);
  else if (Array.isArray(schema.enum) || schema.const !== undefined) add('string');
  else if (schema.type === undefined && variants.length === 0 && Object.keys(properties).length === 0) add('aberto');
  return found;
}

/** Com prévia lida do registro, o código do endereço é o próprio registro: quem o descreve é a ficha. Com dois, a pessoa precisa ver os dois. */
const showsParams = (card: Pick<FunctionCard, 'route' | 'preview'>): boolean => card.preview?.kind === 'entrada' || paramsOf(card.route).length > 1;
export const paramsOf = (route: string): string[] => [...route.matchAll(/:(\w+)/gu)].map((match) => match[1]!);

function declaredLeaves(card: Pick<FunctionCard, 'route' | 'input' | 'preview'>): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const part of ['params', 'query', 'body'] as const) {
    const schema = card.input[part];
    if (!schema || (part === 'params' && !showsParams(card))) continue;
    for (const [path, kinds] of leavesOf(toContractSchema(schema), '', new Map())) if (path !== '') found.set(part === 'body' ? path : `${part}.${path}`, kinds);
  }
  return found;
}

/** O campo com que a rota confere se o registro ainda é o que foi lido (R-F6-71 e 75). */
export const isReadVersion = (path: string): boolean => /^(?:version|adjustmentVersion|expected(?:Row)?Version)$/u.test(path);

const lastName = (path: string): string => path.replace(/\[\]/gu, '').split('.').pop()!;

/** O que falta para a pessoa conferir tudo o que esta ação faz. Lista vazia = a ficha serve. */
export function fieldProblems(card: FieldCard): string[] {
  const problems: string[] = [];
  const fields: ActionFields = card.fields ?? {};
  const leaves = declaredLeaves(card);
  for (const [path, kinds] of leaves) {
    const field = Object.hasOwn(fields, path) ? fields[path] : undefined;
    if (field === undefined) { problems.push(`o campo ${path} é aceito pela rota e não está em fields: a pessoa confirmaria sem ver.`); continue; }
    if (isReadVersion(path) && (field !== 'servidor' || card.fromBefore === undefined)) { problems.push(`o campo ${path} é a versão lida do registro: declare como servidor e preencha com a da prévia (fromBefore).`); continue; }
    const cents = /cents$/iu.test(path);
    if (field === 'servidor') {
      if (cents) problems.push(`o campo ${path} é dinheiro e não pode ser só do servidor.`);
      else if (card.fromBefore === undefined && !(card.retry.kind === 'chave' && card.retry.field === path)) problems.push(`o campo ${path} diz que é do servidor, mas o servidor não o preenche.`);
      continue;
    }
    if (field.label.trim() === '') problems.push(`o campo ${path} está sem nome para a pessoa.`);
    const numeric = kinds.has('number') || kinds.has('integer');
    if (cents && field.as !== 'centavos') problems.push(`o campo ${path} é dinheiro: declare como centavos.`);
    else if (!cents && kinds.has('aberto') && field.as !== 'estrutura') problems.push(`o campo ${path} é aberto: declare como estrutura.`);
    else if (kinds.has('boolean') && field.as !== 'sim_nao') problems.push(`o campo ${path} é sim ou não: declare como sim_nao.`);
    else if (numeric && !NUMBERS.has(field.as)) problems.push(`o campo ${path} é número: declare como centavos, percentual ou quantidade.`);
    else if (kinds.has('string') && !numeric && soundsLikeMoney(path) && !NUMBERS.has(field.as)) problems.push(`o campo ${path} parece valor: declare como quantidade ou percentual.`);
    if (field.lowers && !wordsOf(lastName(path)).some((word) => LOWERS.has(word))) problems.push(`o campo ${path} diz que diminui o valor (lowers), e o nome não é de desconto, abatimento nem retenção.`);
    if (card.amountCents === 'sem_valor' && field.as === 'centavos' && !field.outsideAmount) problems.push(`o campo ${path} é dinheiro, mas a ficha diz que a ação não tem valor.`);
  }
  for (const path of Object.keys(fields)) if (!leaves.has(path)) problems.push(`fields fala de ${path}, que a rota não aceita.`);
  return [...problems, ...writeProblems(card)];
}

/** F7-FIX-K4B (N1 e N4): o que a rota grava também é dito pela ficha. O serviço e o banco conferem depois; aqui é o que dá para ver sem rodar. */
function writeProblems(card: FieldCard): string[] {
  const problems: string[] = [];
  const reads = card.preview !== undefined && card.preview.kind !== 'entrada';
  if (card.records === undefined && card.createsOnly === undefined) problems.push(`${reads ? 'a prévia lê um registro, e a' : 'a'} ficha não diz qual (records): uma mudança no meio passaria. Se a ação só cria, diga por quê (createsOnly).`);
  if (card.createsOnly !== undefined) {
    if (card.createsOnly.trim() === '') problems.push('createsOnly está sem o motivo.');
    if (card.records !== undefined) problems.push('a ficha diz records e createsOnly: ou a ação muda um registro, ou só cria.');
    else if (reads || paramsOf(card.route).length > 0) problems.push('createsOnly não vale aqui: a rota ou a prévia falam de um registro que já existe. Diga qual (records).');
  }
  for (const { table, why } of card.alsoUpdates ?? []) if (why.trim() === '') problems.push(`alsoUpdates de ${table} está sem o motivo.`);
  if (card.alsoUpdates !== undefined && card.alsoUpdates.length > 0 && card.records === undefined) problems.push('alsoUpdates fala de registros ligados aos de records, e a ficha não tem records.');
  if ((card.alsoUpdates?.length ?? 0) > 10) problems.push('alsoUpdates tem mais de dez ligações: não caberiam na prévia.');
  if (card.sendsOut !== undefined && card.sendsOut.trim() === '') problems.push('sendsOut está sem dizer com quem a rota fala e o quê.');
  if (!Number.isInteger(card.version) || card.version! < 1) problems.push('a ficha não diz a versão (version): 1 quando nasce, e mais 1 quando muda o que ela diz da rota.');
  const { outsideProof } = card.outcome ?? {};
  if (outsideProof !== undefined && (outsideProof.trim() === '' || card.sendsOut === undefined || card.outcome?.judge === undefined)) problems.push('outsideProof só vale com sendsOut e com judge, e diz o que prova que quem está de fora não fez.');
  if ((card.writesOnce === true) === (card.releaseAfterWrite !== undefined && card.releaseAfterWrite.trim() !== '')) problems.push('a ficha não diz se a rota grava tudo de uma vez: writesOnce com prova em teste, ou releaseAfterWrite com o motivo.');
  else if (card.writesOnce === true && card.releaseAfterWrite !== undefined) problems.push('a ficha diz writesOnce e releaseAfterWrite: fique com um.');
  return problems;
}

export interface SentField { path: string; /** Onde está, a partir da entrada: `['body', 'installments', 0, 'amountCents']`. */ at: (string | number)[]; field: ActionField; value: unknown }

/** Tudo o que veio na entrada, na ordem da ficha: a mesma entrada dá sempre o mesmo texto. `undeclared`: o primeiro caminho que a ficha não descreve. */
export function sentFields(card: FieldCard, input: Record<string, unknown>): { sent: SentField[]; undeclared?: string } {
  const fields: ActionFields = card.fields ?? {};
  const sent: SentField[] = [];
  const known = Object.keys(fields);
  const place = (path: string): number => { const at = known.findIndex((name) => name === path || name.startsWith(`${path}.`) || name.startsWith(`${path}[`)); return at === -1 ? known.length : at; };
  let undeclared: string | undefined;
  const walk = (value: unknown, path: string, at: (string | number)[]): void => {
    if (value === undefined) return;
    const field = Object.hasOwn(fields, path) ? fields[path] : undefined;
    if (field === 'servidor') return;
    if (field !== undefined && (field.as === 'estrutura' || !(Array.isArray(value) || isRecord(value)))) { sent.push({ path, at, field, value }); return; }
    if (Array.isArray(value)) {
      // Lista vazia também é uma escolha: apaga o que havia.
      if (value.length === 0) sent.push({ path, at, field: { label: labelUnder(fields, path), as: 'texto' }, value: null });
      for (const [index, item] of value.entries()) walk(item, `${path}[]`, [...at, index]);
    } else if (isRecord(value)) {
      const open = path === '' || path.endsWith('.') ? undefined : `${path}.*`;
      const items = Object.entries(value).map(([name, item]) => ({ name, item, inside: path === '' || path.endsWith('.') ? `${path}${name}` : `${path}.${name}` }));
      items.sort((a, b) => place(a.inside) - place(b.inside) || (a.name < b.name ? -1 : 1));
      for (const { name, item, inside } of items) {
        if (open !== undefined && Object.hasOwn(fields, open) && place(inside) === known.length) sent.push({ path: open, at: [...at, name], field: fields[open] as ActionField, value: { [name]: item } });
        else walk(item, inside, [...at, name]);
      }
    } else if (value === null && place(path) < known.length) sent.push({ path, at, field: { label: labelUnder(fields, path), as: 'texto' }, value: null });
    else undeclared ??= path;
  };
  if (showsParams(card)) walk(input.params, 'params.', ['params']);
  walk(input.query, 'query.', ['query']);
  walk(input.body, '', ['body']);
  return { sent, ...(undeclared === undefined ? {} : { undeclared }) };
}

/** O nome de um grupo de campos que veio vazio: o do primeiro campo dele. */
function labelUnder(fields: ActionFields, path: string): string {
  const inside = Object.entries(fields).find(([known, field]) => field !== 'servidor' && (known.startsWith(`${path}.`) || known.startsWith(`${path}[`)))?.[1];
  return inside !== undefined && inside !== 'servidor' ? inside.label : lastName(path);
}

/** Tabelas de onde sai o nome mostrado no lugar do código. */
const NAMED = ['parties', 'fin_bank_accounts', 'fin_categories', 'catalog_items', 'price_lists', 'salespeople'] as const;
export type NamedTable = typeof NAMED[number];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export async function readNames(tx: DatabaseTransaction, { tenantId, companyId }: { tenantId: string; companyId: string }, sent: readonly SentField[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const table of NAMED) {
    const ids = [...new Set(sent.flatMap(({ field, value }) => (field.as === 'registro' && field.table === table && typeof value === 'string' && UUID.test(value) ? [value.toLowerCase()] : [])))];
    if (ids.length === 0) continue;
    const { rows } = await tx.execute(sql`SELECT id::text AS id, name FROM public.${sql.raw(table)} WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
    for (const row of rows as { id: string; name: string }[]) names.set(row.id, row.name);
  }
  return names;
}

export const reais = (cents: number): string => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/gu, ' ');

function shown({ as }: ActionField, value: unknown, names: ReadonlyMap<string, string>): string {
  if (value === null || value === '') return 'vazio';
  if (as === 'sim_nao') return value === true ? 'sim' : value === false ? 'não' : quoted(value);
  if (as === 'centavos' && typeof value === 'number') return reais(value);
  if (as === 'data' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)) return value.split('-').reverse().join('/');
  if (as === 'registro' && typeof value === 'string') {
    const name = names.get(value.toLowerCase());
    return name === undefined ? `código ${quoted(value)}` : `${quoted(name)} (código ${cleanText(value, 9).replace('…', '')})`;
  }
  if (as === 'estrutura') return quoted(canonicalJson(value), MAX_DETAILS + 1);
  const text = cleanText(value, Number.MAX_SAFE_INTEGER);
  const hidden = [...text].length - MAX_TEXT;
  return hidden > 0 ? `${quoted(text, MAX_TEXT)} (e mais ${hidden + 1} letras)` : quoted(text, MAX_TEXT);
}

/** Os campos enviados, em frase. `null` = não cabe num resumo que alguém consiga ler. */
export function describeFields(sent: readonly SentField[], names: ReadonlyMap<string, string>): string | null {
  const text = sent.map(({ at, field, value }) => {
    const place = at.filter((step): step is number => typeof step === 'number').map((step) => step + 1).join('.');
    return `${field.label}${place === '' ? '' : ` ${place}`}: ${shown(field, value, names)}`;
  }).join('; ');
  return text.length > MAX_DETAILS ? null : text;
}

/**
 * O primeiro campo de dinheiro, quantidade ou percentual que a conta da ficha mede errado. A prova é a própria conta, com o campo aumentado: tem de
 * aumentar o valor (ou diminuir, em `lowers`), e centavo sozinho entra inteiro. A que esquece os juros dá o mesmo valor; a que troca o sinal, menos.
 * Conta que não sabe dizer (`null`) passa: aí a ação vai para a tela.
 */
export function unmeasuredField(card: FieldCard, input: Record<string, unknown>, sent: readonly SentField[], amountOf: (input: Record<string, unknown>) => number | 'sem_valor' | null): string | undefined {
  const amount = amountOf(input);
  if (amount === null || amount === 'sem_valor') return undefined;
  const multiplied = sent.some(({ field }) => field.as === 'quantidade' || field.as === 'percentual');
  return sent.find(({ at, field, value }) => {
    if (!NUMBERS.has(field.as) || field.outsideAmount || value === null) return false;
    const number = Number(value);
    if (!Number.isFinite(number)) return false;
    // O segundo aumento é para o percentual que some no arredondamento de um valor pequeno.
    const steps = [1, 1_000_000].map((more) => {
      const changed = amountOf(withValue(input, at, typeof value === 'string' ? String(number + more) : number + more));
      return typeof changed === 'number' ? { more, moved: (changed - amount) * (field.lowers ? -1 : 1) } : null;
    });
    const known = steps.filter((step) => step !== null);
    if (known.length === 0) return false;
    if (known.some(({ moved }) => moved < 0)) return true;
    return field.as === 'centavos' && !multiplied ? known.some(({ more, moved }) => moved < more) : known.length === steps.length && known.every(({ moved }) => moved === 0);
  })?.path;
}

function withValue(input: Record<string, unknown>, at: readonly (string | number)[], value: unknown): Record<string, unknown> {
  const copy = structuredClone(input);
  let place = copy as Record<string | number, unknown>;
  for (const step of at.slice(0, -1)) place = place[step] as Record<string | number, unknown>;
  place[at.at(-1)!] = value;
  return copy;
}
