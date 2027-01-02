import { createHash } from 'node:crypto';

import { FINANCE_PAYMENT_METHODS, businessToday } from '../../../../shared/src/finance.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import { lockTitles } from '../../finance/ledger/lock-titles.js';
import { RowErrors, maxLength, money, text } from './target.js';
import { partyReach } from '../../parties/party-reach.js';

import type { ReachableParty } from '../../parties/party-reach.js';
import type { EffectiveAccess } from '../../../../shared/src/access-control.js';
import type { FinanceDirection, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { FinanceLedgerAuditWriter, FinanceLedgerServiceDeps } from '../../finance/ledger/ledger.service.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { DocumentAggregate } from '../../finance/ledger/ledger.types.js';
import type { FinanceBankAccount, FinanceCategory, FinanceCostCenter, FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { ImportScope } from '../import.types.js';
import type { CellValue, ExistingRecord, ImportContextRequest, ImportTargetDefinition, ImportTargetWriter, ImportWriteOptions, NormalizeOutcome, RowValues } from './target.js';

/**
 * F3-C7: contas a pagar e a receber vindas de outro ERP (planilha) → títulos do financeiro (B2/B3).
 *
 * Prévia (nada gravado): cada linha é uma parcela. A pessoa casa com o cadastro (F2) pelo CPF/CNPJ ou
 * pelo nome (sem acento e sem caixa; nome repetido pede o documento); sem par → "Cadastre ou importe a
 * pessoa antes". Categoria, centro de custo e conta pelo nome do cadastro do financeiro; categoria que
 * não existe → erro com a mais parecida do tipo certo. Valor negativo sem direção = a pagar (Conta
 * Azul). Linha paga (data do pagamento, com ou sem valor pago) → a baixa entra junto, `source:
 * 'migracao'`, sem multa nem juros calculados (o pago a mais vira juros; o pago a menos, baixa
 * parcial). O escopo do perfil (conta e centro de custo, A1) e o direito de lançar e baixar na direção
 * do título são conferidos AQUI, por linha, e de novo pelo serviço do razão na gravação (falha fechada).
 *
 * Duplicidade: a chave é o hash do título (direção, pessoa, descrição, documento, competência,
 * vencimento, valor, categoria, centro, conta, forma, observação) — não do pagamento: a mesma planilha
 * de novo, ou a mesma conta que depois foi paga no outro sistema, não vira título repetido. O título
 * nasce com a chave de idempotência `imp:<hash>:<geração>` (o id sai dela por HKDF no razão): repetir
 * o bloco ou duas importações simultâneas da mesma linha caem no MESMO título. Depois de desfeito (título
 * cancelado), a mesma linha entra de novo na geração seguinte.
 *
 * Desfazer: estorna as baixas que a importação deu e cancela as parcelas (o razão só ganha linhas). Título
 * que já teve outra baixa, renegociação ou cobrança aberta fica, com o motivo.
 */
export const FINANCE_TITLE_KEY_LABEL = 'título (mesma pessoa, descrição, documento, vencimento, valor e categoria)';
const MAX_GENERATIONS = 50;
const UNDO_REASON = 'Importação desfeita';
const IMMUTABLE_MESSAGE = 'Este título já foi importado. Título do financeiro não se atualiza por planilha: altere pela tela do título. A linha foi pulada.';

type PartyRef = { id: string; name: string; kind: 'pf' | 'pj' | 'estrangeiro' };

/** O que a prévia leu da empresa (uma vez por planilha). */
export interface FinanceTitlesContext {
  kind: 'finance-titles';
  today: string;
  actorId: string;
  access?: EffectiveAccess;
  partiesByDocument: ReadonlyMap<string, PartyRef>;
  partiesByName: ReadonlyMap<string, PartyRef[]>;
  categories: readonly FinanceCategory[];
  costCenters: readonly FinanceCostCenter[];
  accounts: readonly FinanceBankAccount[];
}

/** Registro normalizado da linha (vai para `data_import_rows.normalized` e para a gravação). */
export interface FinanceTitleRecord {
  direction: FinanceDirection;
  partyId?: string;
  description: string;
  documentNumber?: string;
  competenceDate: string;
  dueDate: string;
  amountCents: number;
  categoryId: string;
  costCenterId?: string;
  accountId?: string;
  paymentMethod?: FinancePaymentMethod;
  notes?: string;
  paidCents?: number;
  paidOn?: string;
  hash: string;
}

/* ------------------------------------------------------------------------------------------------
 * Leitura de célula
 * ---------------------------------------------------------------------------------------------- */

/** Sem acento, minúsculo, um espaço entre palavras. */
export function plainName(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/** CPF (11 dígitos) ou CNPJ (12 letras/dígitos + 2 dígitos) sem pontuação; `null` se não parece documento. */
export function documentOf(raw: string): string | null {
  const compact = raw.replace(/[.\-/\s]/gu, '').toUpperCase();
  if (/^\d{10}$/u.test(compact)) return `0${compact}`;
  if (/^\d{11}$/u.test(compact)) return compact;
  if (/^\d{13}$/u.test(compact)) return `0${compact}`;
  if (/^[0-9A-Z]{12}\d{2}$/u.test(compact) && /\d/u.test(compact)) return compact;
  return null;
}

/** dd/mm/aaaa, aaaa-mm-dd ou número de série do Excel → AAAA-MM-DD; `null` se inválida. */
export function parseSheetDate(raw: string): string | null {
  let year: number;
  let month: number;
  let day: number;
  let match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/u.exec(raw);
  if (match) {
    [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+Z?)?$/u.exec(raw))) {
    [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if (/^\d{1,5}$/u.test(raw)) {
    const date = new Date(Date.UTC(1899, 11, 30) + Number(raw) * 86_400_000);
    [year, month, day] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
  } else {
    return null;
  }
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const check = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso || year < 1900) return null;
  return iso;
}

/** Competência: data, AAAA-MM ou MM/AAAA (dia 1). */
function parseCompetence(raw: string): string | null {
  const date = parseSheetDate(raw);
  if (date) return date;
  let match = /^(\d{4})-(\d{1,2})$/u.exec(raw);
  if (!match) {
    match = /^(\d{1,2})[/.-](\d{4})$/u.exec(raw);
    if (match) return parseSheetDate(`01/${match[1]}/${match[2]}`);
    return null;
  }
  return parseSheetDate(`01/${match[2]}/${match[1]}`);
}

/** "dd/mm/aaaa" para a mensagem. */
export function brDate(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

function parseDirection(raw: string | undefined): FinanceDirection | 'invalid' | undefined {
  if (raw === undefined) return undefined;
  const value = plainName(raw);
  if (/^(receber|a receber|r|cr|receita|entrada|credito|recebimento|conta a receber|contas a receber)$/u.test(value)) return 'receber';
  if (/^(pagar|a pagar|p|cp|despesa|saida|debito|pagamento|conta a pagar|contas a pagar)$/u.test(value)) return 'pagar';
  return 'invalid';
}

const METHOD_ALIASES: ReadonlyArray<[RegExp, FinancePaymentMethod]> = [
  [/^(boleto ?pix|boleto hibrido|bolepix)$/u, 'boleto_pix'],
  [/^pix automatico$/u, 'pix_automatico'],
  [/^pix/u, 'pix'],
  [/^boleto/u, 'boleto'],
  [/^(dinheiro|especie|caixa)$/u, 'dinheiro'],
  [/^(cartao de credito|credito|cartao credito|cc)$/u, 'cartao_credito'],
  [/^(cartao de debito|debito|cartao debito|cd)$/u, 'cartao_debito'],
  [/^(link de pagamento|link do cartao|link cartao|link)$/u, 'link_cartao'],
  [/^ted$/u, 'ted'],
  [/^(transferencia|transferencia bancaria|doc)$/u, 'transferencia'],
  [/^(debito automatico|debito em conta)$/u, 'debito_automatico'],
  [/^cheque/u, 'cheque'],
  [/^deposito/u, 'deposito'],
  [/^(carteira digital|carteira)$/u, 'carteira_digital'],
  [/^(credito na loja|credito loja)$/u, 'credito_loja'],
  [/^vale alimentacao$/u, 'vale_alimentacao'],
  [/^vale refeicao$/u, 'vale_refeicao'],
  [/^(vale presente|voucher)$/u, 'vale_presente'],
  [/^cashback$/u, 'cashback'],
  [/^permuta$/u, 'permuta'],
  [/^a combinar$/u, 'a_combinar'],
];

/** Forma de pagamento do outro sistema → a do DZ23; desconhecida → `outro` (só informativo). */
export function paymentMethodOf(raw: string): FinancePaymentMethod {
  const value = plainName(raw);
  if ((FINANCE_PAYMENT_METHODS as readonly string[]).includes(value.replace(/ /gu, '_'))) return value.replace(/ /gu, '_') as FinancePaymentMethod;
  return METHOD_ALIASES.find(([pattern]) => pattern.test(value))?.[1] ?? 'outro';
}

function distance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const above = previous[j]!;
      previous[j] = Math.min(previous[j]! + 1, previous[j - 1]! + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return previous[right.length]!;
}

/** Os nomes mais parecidos (no máximo 3), o mais perto primeiro. */
export function closestNames(wanted: string, names: readonly string[]): string[] {
  const key = plainName(wanted);
  return [...new Set(names)]
    .map((name) => ({ name, score: distance(key, plainName(name)) - (plainName(name).includes(key) || key.includes(plainName(name)) ? 3 : 0) }))
    .sort((left, right) => left.score - right.score || left.name.localeCompare(right.name, 'pt-BR'))
    .slice(0, 3)
    .map((entry) => entry.name);
}

function suggestion(wanted: string, names: readonly string[]): string {
  const found = closestNames(wanted, names);
  if (found.length === 0) return 'Cadastre a categoria no financeiro antes.';
  return `Você quis dizer "${found[0]}"?${found.length > 1 ? ` Outras parecidas: ${found.slice(1).map((name) => `"${name}"`).join(', ')}.` : ''} Corrija o nome ou cadastre a categoria no financeiro.`;
}

/* ------------------------------------------------------------------------------------------------
 * Acesso por linha (A1): direito na direção e escopo de conta e centro de custo
 * ---------------------------------------------------------------------------------------------- */

export const DIRECTION_RESOURCE = { receber: 'finance_receivables', pagar: 'finance_payables' } as const;

function scopeList(access: EffectiveAccess | undefined, field: 'bankAccountIds' | 'costCenterIds'): ReadonlySet<string> | 'all' {
  if (!access || access.isOwner) return 'all';
  const value = access.scopes?.[field];
  return value === 'all' ? 'all' : new Set((Array.isArray(value) ? value : []).map((id) => id.toLowerCase()));
}

function allowed(context: FinanceTitlesContext, direction: FinanceDirection, action: 'create' | 'edit'): boolean {
  if (!context.access) return true;
  return decideAccess(context.actorId, context.access, { resource: DIRECTION_RESOURCE[direction], action }).allowed;
}

/* ------------------------------------------------------------------------------------------------
 * Destino (regra da linha)
 * ---------------------------------------------------------------------------------------------- */

function cellOf(values: RowValues, field: string): CellValue | undefined {
  return values.get(field);
}

function byName<T extends { name: string; active: boolean }>(items: readonly T[], raw: string): { match?: T; inactive?: T; ambiguous?: boolean } {
  const key = plainName(raw);
  const same = items.filter((item) => plainName(item.name) === key);
  const active = same.filter((item) => item.active);
  if (active.length > 1) return { ambiguous: true };
  if (active.length === 1) return { match: active[0]! };
  return same[0] ? { inactive: same[0] } : {};
}

function resolveParty(context: FinanceTitlesContext, values: RowValues, errors: RowErrors): string | undefined {
  const documentCell = cellOf(values, 'partyDocument');
  const nameCell = cellOf(values, 'party');
  const documentRaw = text(values, 'partyDocument');
  const nameRaw = text(values, 'party');
  if (documentRaw !== undefined) {
    const document = documentOf(documentRaw);
    if (!document) {
      errors.add(documentCell, 'party', `CPF/CNPJ "${documentRaw}" inválido. Confira os números.`);
      return undefined;
    }
    const party = context.partiesByDocument.get(document);
    if (!party) {
      errors.add(documentCell, 'party', `Nenhuma pessoa com o CPF/CNPJ ${documentRaw} nesta empresa. Cadastre ou importe a pessoa antes (Importar > Clientes ou Fornecedores).`, 'reference_unknown');
      return undefined;
    }
    return party.id;
  }
  if (nameRaw === undefined) return undefined;
  const asDocument = documentOf(nameRaw);
  if (asDocument && /\d{2,}/u.test(nameRaw)) {
    const party = context.partiesByDocument.get(asDocument);
    if (party) return party.id;
    errors.add(nameCell, 'party', `Nenhuma pessoa com o CPF/CNPJ ${nameRaw} nesta empresa. Cadastre ou importe a pessoa antes (Importar > Clientes ou Fornecedores).`, 'reference_unknown');
    return undefined;
  }
  const found = context.partiesByName.get(plainName(nameRaw)) ?? [];
  if (found.length > 1) {
    errors.add(nameCell, 'party', `Mais de uma pessoa com o nome "${nameRaw}". Use o CPF/CNPJ na coluna da pessoa para escolher.`);
    return undefined;
  }
  if (found.length === 0) {
    errors.add(nameCell, 'party', `Pessoa "${nameRaw}" não encontrada nesta empresa. Cadastre ou importe a pessoa antes (Importar > Clientes ou Fornecedores).`, 'reference_unknown');
    return undefined;
  }
  return found[0]!.id;
}

function resolveCategory(context: FinanceTitlesContext, values: RowValues, direction: FinanceDirection | undefined, errors: RowErrors): string | undefined {
  const raw = text(values, 'category');
  const cell = cellOf(values, 'category');
  if (raw === undefined) {
    errors.add(cell, 'category', 'informe a categoria (como está no financeiro do DZ23).', 'required');
    return undefined;
  }
  const kind = direction === 'pagar' ? 'despesa' : direction === 'receber' ? 'receita' : undefined;
  const ofKind = context.categories.filter((category) => category.active && (kind === undefined || category.kind === kind)).map((category) => category.name);
  // F3-FIX6: nome repetido em receita e despesa (permitido em níveis diferentes) decide pelo tipo da direção da
  // linha. Só sem nenhuma do tipo certo o nome é procurado em todas — para dar o erro de tipo trocado.
  const sameKind = kind === undefined ? context.categories : context.categories.filter((category) => category.kind === kind);
  const byKind = byName(sameKind, raw);
  const { match, inactive, ambiguous } = byKind.match || byKind.ambiguous || byKind.inactive ? byKind : byName(context.categories, raw);
  if (ambiguous) {
    errors.add(cell, 'category', `Há mais de uma categoria "${raw}" ativa. Renomeie uma delas no financeiro e envie de novo.`);
    return undefined;
  }
  if (inactive) {
    errors.add(cell, 'category', `Categoria "${raw}" está desativada. Reative no financeiro ou use outra. ${suggestion(raw, ofKind)}`, 'reference_unknown');
    return undefined;
  }
  if (!match) {
    errors.add(cell, 'category', `Categoria "${raw}" não existe no financeiro. ${suggestion(raw, ofKind)}`, 'reference_unknown');
    return undefined;
  }
  if (kind !== undefined && match.kind !== kind) {
    errors.add(cell, 'category', `Categoria "${match.name}" é de ${match.kind} e o título é a ${direction}: use uma categoria de ${kind}. ${suggestion(raw, ofKind)}`);
    return undefined;
  }
  return match.id;
}

function resolveCostCenter(context: FinanceTitlesContext, values: RowValues, errors: RowErrors): string | undefined {
  const raw = text(values, 'costCenter');
  const cell = cellOf(values, 'costCenter');
  const scope = scopeList(context.access, 'costCenterIds');
  if (raw === undefined) {
    if (scope !== 'all') errors.add(cell, 'costCenter', 'Seu perfil só lança títulos com centro de custo do seu acesso: informe o centro de custo (sem centro fica fora do seu acesso).', 'access_denied');
    return undefined;
  }
  const centers = context.costCenters;
  const key = plainName(raw);
  const same = centers.filter((center) => plainName(center.name) === key || (center.code !== null && plainName(center.code) === key));
  const active = same.filter((center) => center.active);
  if (active.length !== 1) {
    errors.add(cell, 'costCenter', active.length > 1 ? `Há mais de um centro de custo "${raw}". Use o código do centro.`
      : same.length > 0 ? `Centro de custo "${raw}" está desativado. Reative no financeiro ou use outro.`
        : `Centro de custo "${raw}" não existe no financeiro. Cadastre antes ou corrija o nome.`, 'reference_unknown');
    return undefined;
  }
  const center = active[0]!;
  if (scope !== 'all' && !scope.has(center.id.toLowerCase())) {
    errors.add(cell, 'costCenter', `Centro de custo "${center.name}" está fora do seu acesso. Peça a quem administra o financeiro.`, 'access_denied');
    return undefined;
  }
  return center.id;
}

function resolveAccount(context: FinanceTitlesContext, values: RowValues, paid: boolean, errors: RowErrors): FinanceBankAccount | undefined {
  const raw = text(values, 'account');
  const cell = cellOf(values, 'account');
  let account: FinanceBankAccount | undefined;
  if (raw !== undefined) {
    const key = plainName(raw);
    const same = context.accounts.filter((item) => plainName(item.name) === key || (item.accountNumber !== null && item.accountNumber.replace(/\D/gu, '') !== '' && item.accountNumber.replace(/\D/gu, '') === raw.replace(/\D/gu, '')));
    const active = same.filter((item) => item.active);
    if (active.length !== 1) {
      errors.add(cell, 'account', active.length > 1 ? `Há mais de uma conta "${raw}". Renomeie uma delas no financeiro.`
        : same.length > 0 ? `Conta "${raw}" está desativada. Reative no financeiro ou use outra.`
          : `Conta "${raw}" não encontrada no financeiro. Cadastre a conta antes ou corrija o nome.`, 'reference_unknown');
      return undefined;
    }
    account = active[0]!;
  } else if (paid) {
    account = context.accounts.find((item) => item.isDefault && item.active);
    if (!account) {
      errors.add(cell, 'account', 'a linha está paga e a empresa não tem conta padrão: informe a conta do pagamento.', 'required');
      return undefined;
    }
  }
  if (!account) return undefined;
  const scope = scopeList(context.access, 'bankAccountIds');
  if (scope !== 'all' && !scope.has(account.id.toLowerCase())) {
    errors.add(cell, 'account', `Conta "${account.name}" está fora do seu acesso. Peça a quem administra o financeiro.`, 'access_denied');
    return undefined;
  }
  return account;
}

/** Hash do título (sem o pagamento): a chave de duplicidade e a semente do id. */
export function financeTitleHash(record: Omit<FinanceTitleRecord, 'hash' | 'paidCents' | 'paidOn'>): string {
  const parts = [record.direction, record.partyId ?? '', record.description, record.documentNumber ?? '', record.competenceDate, record.dueDate,
    String(record.amountCents), record.categoryId, record.costCenterId ?? '', record.accountId ?? '', record.paymentMethod ?? '', record.notes ?? ''];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export const financeTitlesTarget: ImportTargetDefinition = {
  target: 'finance-titles',
  writer: 'financeTitles',
  normalize(values: RowValues, rawContext?: unknown): NormalizeOutcome {
    const errors = new RowErrors();
    const context = rawContext as FinanceTitlesContext | undefined;
    const keyColumn = cellOf(values, 'description')?.column ?? cellOf(values, 'dueDate')?.column ?? null;
    const fail = (): NormalizeOutcome => ({ normalized: null, errors: errors.list, key: null, keyLabel: FINANCE_TITLE_KEY_LABEL, keyColumn });
    if (!context || context.kind !== 'finance-titles') {
      errors.add(undefined, 'direction', 'Não deu para ler o financeiro da empresa agora. Envie a planilha de novo em instantes.');
      return fail();
    }

    // Direção e valor (negativo sem direção = a pagar, como na Conta Azul).
    const parsedDirection = parseDirection(text(values, 'direction'));
    if (parsedDirection === 'invalid') errors.add(cellOf(values, 'direction'), 'direction', 'direção inválida: use Receber ou Pagar.');
    const signed = money(values, 'amount', errors, { allowNegative: true });
    let direction = parsedDirection === 'invalid' ? undefined : parsedDirection;
    let amountCents: number | undefined;
    if (signed !== undefined) {
      if (signed === 0) {
        errors.add(cellOf(values, 'amount'), 'amount', 'valor zero não vira título. Informe o valor da parcela.');
      } else if (signed < 0) {
        if (direction === 'receber') errors.add(cellOf(values, 'amount'), 'amount', 'valor negativo num título a receber. Tire o sinal de menos ou troque a direção para Pagar.');
        else direction = 'pagar';
        amountCents = -signed;
      } else {
        amountCents = signed;
      }
    } else if (text(values, 'amount') === undefined) {
      errors.add(cellOf(values, 'amount'), 'amount', 'informe o valor da parcela.', 'required');
    }
    if (direction === undefined && parsedDirection === undefined && signed !== undefined && signed > 0) {
      errors.add(cellOf(values, 'direction'), 'direction', 'informe a direção (Receber ou Pagar) ou use valor negativo para as contas a pagar.', 'required');
    }

    // Datas.
    const dueRaw = text(values, 'dueDate');
    const dueDate = dueRaw === undefined ? undefined : parseSheetDate(dueRaw) ?? undefined;
    if (dueRaw === undefined) errors.add(cellOf(values, 'dueDate'), 'dueDate', 'informe o vencimento (dd/mm/aaaa).', 'required');
    else if (!dueDate) errors.add(cellOf(values, 'dueDate'), 'dueDate', `data de vencimento inválida ("${dueRaw}"). Use dd/mm/aaaa.`);
    const competenceRaw = text(values, 'competence');
    let competenceDate = dueDate;
    if (competenceRaw !== undefined) {
      const parsed = parseCompetence(competenceRaw);
      if (!parsed) errors.add(cellOf(values, 'competence'), 'competence', `competência inválida ("${competenceRaw}"). Use dd/mm/aaaa ou mm/aaaa.`);
      else competenceDate = parsed;
    }

    // Pagamento.
    const paidRaw = text(values, 'paidOn');
    const paidOn = paidRaw === undefined ? undefined : parseSheetDate(paidRaw) ?? undefined;
    if (paidRaw !== undefined && !paidOn) errors.add(cellOf(values, 'paidOn'), 'paidOn', `data do pagamento inválida ("${paidRaw}"). Use dd/mm/aaaa.`);
    const paidSigned = money(values, 'paidAmount', errors, { allowNegative: true });
    const paidAmount = paidSigned === undefined ? undefined : Math.abs(paidSigned);
    let paidCents: number | undefined;
    if (paidAmount !== undefined && paidAmount > 0 && paidRaw === undefined) {
      errors.add(cellOf(values, 'paidOn'), 'paidOn', 'a linha tem valor pago: informe a data do pagamento (dd/mm/aaaa).', 'required');
    } else if (paidOn) {
      paidCents = paidAmount !== undefined && paidAmount > 0 ? paidAmount : amountCents;
      if (paidOn > context.today) errors.add(cellOf(values, 'paidOn'), 'paidOn', `pagamento no futuro (${brDate(paidOn)}). Deixe em aberto e dê a baixa no dia.`);
    }
    const paid = paidCents !== undefined && paidCents > 0;

    const partyId = resolveParty(context, values, errors);
    const categoryId = resolveCategory(context, values, direction, errors);
    const costCenterId = resolveCostCenter(context, values, errors);
    const account = resolveAccount(context, values, paid, errors);
    if (paid && account && paidOn && paidOn < account.openingDate) {
      errors.add(cellOf(values, 'paidOn') ?? cellOf(values, 'account'), 'paidOn',
        `pagamento em ${brDate(paidOn)} é antes da abertura da conta "${account.name}" (${brDate(account.openingDate)}). Importe antes o saldo inicial com a data de corte (Importar > Saldos iniciais) ou ajuste a abertura da conta.`);
    }
    if (direction !== undefined) {
      if (!allowed(context, direction, 'create')) {
        errors.add(undefined, 'direction', `Seu perfil não pode lançar contas a ${direction}. Peça a quem administra o financeiro.`, 'access_denied');
      } else if (paid && !allowed(context, direction, 'edit')) {
        errors.add(cellOf(values, 'paidOn'), 'paidOn', `Seu perfil não pode dar baixa em contas a ${direction}: tire a data do pagamento ou peça a quem pode.`, 'access_denied');
      }
    }

    const methodRaw = text(values, 'paymentMethod');
    const paymentMethod = methodRaw === undefined ? undefined : paymentMethodOf(methodRaw);
    const documentNumber = maxLength(values, 'documentNumber', errors, 60, 'Documento');
    const notes = maxLength(values, 'notes', errors, 4000, 'Observações');
    const categoryName = context.categories.find((category) => category.id === categoryId)?.name;
    const description = maxLength(values, 'description', errors, 300, 'Descrição')
      ?? (documentNumber !== undefined ? `Documento ${documentNumber}` : categoryName);

    if (errors.list.length > 0 || direction === undefined || amountCents === undefined || !dueDate || !competenceDate || !categoryId || !description) return fail();
    const base = {
      direction, description, competenceDate, dueDate, amountCents, categoryId,
      ...(partyId ? { partyId } : {}),
      ...(documentNumber !== undefined ? { documentNumber } : {}),
      ...(costCenterId ? { costCenterId } : {}),
      ...(account ? { accountId: account.id } : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(notes !== undefined ? { notes } : {}),
    };
    const hash = financeTitleHash(base);
    const record: FinanceTitleRecord = { ...base, ...(paid && paidCents !== undefined && paidOn ? { paidCents, paidOn } : {}), hash };
    return { normalized: record as unknown as Record<string, unknown>, errors: [], key: `fin:${hash}`, keyLabel: FINANCE_TITLE_KEY_LABEL, keyColumn };
  },
};

/* ------------------------------------------------------------------------------------------------
 * Gravador
 * ---------------------------------------------------------------------------------------------- */

export type PartyHit = { id: string; name: string; tradeName: string | null; kind: 'pf' | 'pj' | 'estrangeiro'; documentValue: string | null } & Pick<ReachableParty, 'ownerId' | 'roles'>;

/** Pessoas da empresa (F2) pelo documento ou pelo nome/nome fantasia (sem acento e sem caixa). */
export interface FinanceImportPartyDirectory {
  lookup(scope: ImportScope, query: { documents: readonly string[]; names: readonly string[] }): Promise<PartyHit[]>;
}

/** Cobrança viva (E1) numa parcela: o desfazer não cancela título com cobrança aberta. */
export interface FinanceImportChargeProbe<FTx> {
  hasOpenCharges(tx: FTx, scope: FinanceScope, installmentIds: readonly string[]): Promise<boolean>;
}

export interface FinanceTitlesImportDeps<Tx, FTx> {
  /** Leitura numa transação própria no escopo da empresa (RLS). */
  read<T>(scope: ImportScope, work: (tx: FTx) => Promise<T>): Promise<T>;
  /** A transação do financeiro dentro da transação do bloco da importação. */
  pick(tx: Tx): FTx;
  ledger: FinanceLedgerRepository<FTx>;
  setup: FinanceSetupRepository<FTx>;
  /** Dependências do serviço do razão com a trilha da importação (mesma transação). */
  serviceDeps(audit: FinanceLedgerAuditWriter<FTx>): FinanceLedgerServiceDeps<FTx>;
  parties: FinanceImportPartyDirectory;
  charges?: FinanceImportChargeProbe<FTx>;
  now?: () => Date;
}

const importKey = (hash: string, generation: number) => `imp:${hash}:${generation}`;
const settlementRef = (documentId: string) => `imp:${documentId}`;

function isImportSettlement(aggregate: DocumentAggregate, settlement: DocumentAggregate['settlements'][number]): boolean {
  return settlement.kind === 'baixa' && settlement.source === 'migracao' && settlement.sourceRef === settlementRef(aggregate.document.id);
}

function recordOf(value: Record<string, unknown>): FinanceTitleRecord {
  return value as unknown as FinanceTitleRecord;
}

function requireAccess(options: ImportWriteOptions | undefined): EffectiveAccess {
  if (!options?.access) throw new Error('IMPORT_FINANCE_ACCESS_REQUIRED');
  return options.access;
}

function requireAudit(options: ImportWriteOptions | undefined): NonNullable<ImportWriteOptions['audit']> {
  if (!options?.audit) throw new Error('IMPORT_FINANCE_AUDIT_REQUIRED');
  return options.audit;
}

export function financeTitlesImportWriter<Tx, FTx>(deps: FinanceTitlesImportDeps<Tx, FTx>): ImportTargetWriter<Tx> {
  const service = (options: ImportWriteOptions | undefined) => {
    const audit = requireAudit(options);
    return new FinanceLedgerService(deps.serviceDeps(async (event) => { await audit(event); }));
  };

  /** Geração livre da linha: a 1ª sem título, ou a do título vivo (repetir cai no mesmo título). */
  async function generation(tx: FTx, scope: FinanceScope, hash: string): Promise<{ generation: number; aliveId: string | null }> {
    for (let index = 0; index < MAX_GENERATIONS; index += 1) {
      const id = await deps.ledger.findByIdempotencyKey(tx, scope, 'document', importKey(hash, index));
      if (!id) return { generation: index, aliveId: null };
      const aggregate = await deps.ledger.findDocument(tx, scope, id);
      if (aggregate && aggregate.document.status !== 'cancelado') return { generation: index, aliveId: id };
    }
    throw new Error('IMPORT_FINANCE_TOO_MANY_GENERATIONS');
  }

  function existingOf(aggregate: DocumentAggregate): ExistingRecord {
    return {
      id: aggregate.document.id,
      ownerId: aggregate.document.ownerId,
      immutable: { message: IMMUTABLE_MESSAGE },
      finance: { direction: aggregate.document.direction, settled: aggregate.settlements.some((row) => isImportSettlement(aggregate, row)) },
    };
  }

  async function referenced(tx: FTx, scope: FinanceScope, id: string): Promise<boolean> {
    const aggregate = await deps.ledger.findDocument(tx, scope, id);
    if (!aggregate || aggregate.document.status === 'cancelado') return false;
    const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf).filter((value): value is string => value !== null));
    const foreign = aggregate.settlements.some((row) => row.kind === 'baixa' && !isImportSettlement(aggregate, row) && !reversed.has(row.id));
    if (foreign || aggregate.document.status === 'renegociado' || aggregate.installments.some((row) => row.status === 'renegociada')) return true;
    return deps.charges ? deps.charges.hasOpenCharges(tx, scope, aggregate.installments.map((row) => row.id)) : false;
  }

  return {
    inUseMessage: 'O título já teve outra baixa, renegociação ou cobrança aberta depois da importação: ficou como está. Estorne ou cancele pela tela do título.',

    async context(scope, rows, request: ImportContextRequest) {
      const documents = new Set<string>();
      const names = new Set<string>();
      for (const values of rows) {
        for (const field of ['party', 'partyDocument']) {
          const raw = text(values, field);
          if (raw === undefined) continue;
          const document = documentOf(raw);
          if (document && (field === 'partyDocument' || /\d{2,}/u.test(raw))) documents.add(document);
          else names.add(plainName(raw));
        }
      }
      const found = documents.size + names.size > 0 ? await deps.parties.lookup(scope, { documents: [...documents], names: [...names] }) : [];
      const hits = request.access ? found.filter(partyReach(request.actorId, request.access, scope)) : found;
      const partiesByDocument = new Map<string, PartyRef>();
      const partiesByName = new Map<string, PartyRef[]>();
      for (const hit of hits) {
        const ref: PartyRef = { id: hit.id, name: hit.name, kind: hit.kind };
        if (hit.documentValue) partiesByDocument.set(hit.documentValue, ref);
        for (const label of new Set([plainName(hit.name), ...(hit.tradeName ? [plainName(hit.tradeName)] : [])])) {
          const list = partiesByName.get(label) ?? [];
          if (!list.some((item) => item.id === ref.id)) list.push(ref);
          partiesByName.set(label, list);
        }
      }
      const loaded = await deps.read(scope, async (tx) => ({
        categories: await deps.setup.listCategories(tx, scope),
        costCenters: await deps.setup.listCostCenters(tx, scope),
        accounts: await deps.setup.listBankAccounts(tx, scope),
      }));
      // F4-H5 (F3 B1): "hoje" da EMPRESA (fuso dela), não o de Brasília.
      const today = await deps.read(scope, async (tx) => businessToday(deps.now?.(), await businessTimeZoneOf(deps.setup, tx, scope)));
      const context: FinanceTitlesContext = {
        kind: 'finance-titles', today, actorId: request.actorId, ...(request.access ? { access: request.access } : {}),
        partiesByDocument, partiesByName, ...loaded,
      };
      return context;
    },

    async findExisting(scope, keys) {
      const found = new Map<string, ExistingRecord>();
      await deps.read(scope, async (tx) => {
        for (const key of keys) {
          const hash = key.replace(/^fin:/u, '');
          const { aliveId } = await generation(tx, scope, hash);
          if (!aliveId) continue;
          const aggregate = await deps.ledger.findDocument(tx, scope, aliveId);
          if (aggregate) found.set(key, existingOf(aggregate));
        }
      });
      return found;
    },

    async createMany(tx, scope, records, actorId, _batchId, options) {
      const access = requireAccess(options);
      const ledger = service(options);
      const ftx = deps.pick(tx);
      const actor = { actorId, access, via: 'api' as const };
      const ids: string[] = [];
      for (const raw of records) {
        const record = recordOf(raw);
        const { generation: index } = await generation(ftx, scope, record.hash);
        const view = await ledger.createDocument(ftx, actor, scope, {
          direction: record.direction,
          ...(record.partyId ? { partyId: record.partyId } : {}),
          description: record.description,
          ...(record.documentNumber !== undefined ? { documentNumber: record.documentNumber } : {}),
          competenceDate: record.competenceDate,
          origin: 'importacao',
          ownerId: actorId,
          allocations: [{ categoryId: record.categoryId, ...(record.costCenterId ? { costCenterId: record.costCenterId } : {}), amountCents: record.amountCents }],
          installments: [{ dueDate: record.dueDate, amountCents: record.amountCents }],
          ...(record.accountId ? { expectedBankAccountId: record.accountId } : {}),
          ...(record.paymentMethod ? { paymentMethod: record.paymentMethod } : {}),
          ...(record.notes !== undefined ? { notes: record.notes } : {}),
          idempotencyKey: importKey(record.hash, index),
        });
        const documentId = view.document.id;
        if (record.paidCents !== undefined && record.paidCents > 0 && record.paidOn && record.accountId) {
          const principalCents = Math.min(record.paidCents, record.amountCents);
          await ledger.settle(ftx, actor, scope, {
            installmentId: view.installments[0]!.id,
            paidOn: record.paidOn,
            bankAccountId: record.accountId,
            method: record.paymentMethod ?? 'outro',
            principalCents,
            fineCents: 0,
            interestCents: record.paidCents - principalCents,
            discountCents: 0,
            source: 'migracao',
            sourceRef: settlementRef(documentId),
            idempotencyKey: `imp-pay:${documentId}`,
          });
        }
        ids.push(documentId);
      }
      return ids;
    },

    async update() {
      // Título do financeiro nunca é atualizado pela importação (ExistingRecord.immutable): a linha é pulada.
      throw new Error('IMPORT_FINANCE_TITLE_IMMUTABLE');
    },

    async getMany(scope, ids) {
      const found = new Map<string, ExistingRecord>();
      await deps.read(scope, async (tx) => {
        for (const id of ids) {
          const aggregate = await deps.ledger.findDocument(tx, scope, id);
          if (aggregate && aggregate.document.status !== 'cancelado') found.set(aggregate.document.id, existingOf(aggregate));
        }
      });
      return found;
    },

    async isReferenced(scope, id, tx) {
      return tx === undefined ? deps.read(scope, (inner) => referenced(inner, scope, id)) : referenced(deps.pick(tx), scope, id);
    },

    async lockForRemoval(tx, scope, ids) {
      await lockTitles(deps.ledger, deps.pick(tx), scope, ids);
    },

    async remove(tx, scope, id, actorId, options) {
      const access = requireAccess(options);
      const ledger = service(options);
      const ftx = deps.pick(tx);
      const actor = { actorId, access, via: 'api' as const };
      const aggregate = await deps.ledger.findDocument(ftx, scope, id);
      if (!aggregate || aggregate.document.status === 'cancelado') return;
      const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf).filter((value): value is string => value !== null));
      for (const settlement of aggregate.settlements) {
        if (!isImportSettlement(aggregate, settlement) || reversed.has(settlement.id)) continue;
        await ledger.reverseSettlement(ftx, actor, scope, { settlementId: settlement.id, reason: UNDO_REASON, idempotencyKey: `imp-undo:${settlement.id}` });
      }
      const open = aggregate.installments.filter((row) => row.status !== 'cancelada').map((row) => row.id);
      if (open.length > 0) await ledger.cancelInstallments(ftx, actor, scope, { installmentIds: open, reason: UNDO_REASON });
    },
  };
}
