import { isUf } from '../../../../shared/src/state-registration.js';
import { normalizePartyInput } from '../../parties/parties.repository.js';
import { PartyApiError, parsePartyDocument, parseStateRegistration } from '../../parties/parties.service.js';
import { PartiesRepositoryError } from '../../parties/parties.types.js';
import { RowErrors, integer, maxLength, money, text } from './target.js';

import type { PartyAddressInput, PartyDocument, PartyInput, PartyKind, PartyRole } from '../../parties/parties.types.js';
import type { ImportTargetDefinition, NormalizeOutcome, RowValues } from './target.js';

/**
 * F2-E1: linha da planilha → pessoa (cliente ou fornecedor). Documento e inscrição estadual pelas
 * regras da A4 (as mesmas da API de pessoas, B3); no fim, a normalização do repositório (B1) confere
 * os limites que o banco também confere — o que passar aqui grava.
 */
const ROLE_BY_TARGET = { clientes: 'customer', fornecedores: 'supplier' } as const satisfies Record<string, PartyRole>;

const ADDRESS_FIELDS = ['postalCode', 'street', 'number', 'complement', 'district', 'city', 'state'] as const;

function parseKind(raw: string | undefined): PartyKind | 'invalid' | undefined {
  if (raw === undefined) return undefined;
  const value = raw.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase().trim();
  if (/^(pf|f|fisica|pessoa fisica|cpf)$/u.test(value)) return 'pf';
  if (/^(pj|j|juridica|pessoa juridica|cnpj|empresa)$/u.test(value)) return 'pj';
  if (/^(e|ex|estrangeiro|estrangeira|exterior)$/u.test(value)) return 'estrangeiro';
  return 'invalid';
}

/** O Excel tira o zero da frente de documento digitado como número: 10 dígitos → CPF, 13 → CNPJ. */
function restoreLeadingZeros(raw: string): string {
  if (/^\d{10}$/u.test(raw)) return `0${raw}`;
  if (/^\d{13}$/u.test(raw)) return `0${raw}`;
  return raw;
}

function documentLabelFor(raw: string, kind: PartyKind | undefined): string {
  if (kind === 'pf') return 'CPF';
  if (kind === 'pj') return 'CNPJ';
  const size = raw.replace(/[^0-9A-Za-z]/gu, '').length;
  return size === 11 ? 'CPF' : size === 14 ? 'CNPJ' : 'CPF/CNPJ';
}

function parseDate(raw: string): string | null {
  let year: number;
  let month: number;
  let day: number;
  let match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/u.exec(raw);
  if (match) {
    [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw))) {
    [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if (/^\d{1,5}$/u.test(raw)) {
    // Data guardada como número de série do Excel (dias desde 30/12/1899).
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

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** Campo do repositório (B1) → campo da planilha, para pôr o erro na coluna certa. */
function columnFieldOf(repositoryField: string | undefined): string | null {
  if (!repositoryField) return null;
  const address = /^addresses\[\d+\]\.(\w+)$/u.exec(repositoryField);
  if (address) return address[1]!;
  if (repositoryField.startsWith('tags')) return 'tags';
  if (repositoryField === 'creditLimitCents') return 'creditLimit';
  if (repositoryField === 'stateRegistrationUf') return 'state';
  return repositoryField;
}

export function partiesTarget(target: 'clientes' | 'fornecedores'): ImportTargetDefinition {
  const role: PartyRole = ROLE_BY_TARGET[target];
  return {
    target,
    writer: 'parties',
    normalize(values: RowValues): NormalizeOutcome {
      const errors = new RowErrors();
      const name = text(values, 'name');
      if (name === undefined && values.has('name')) errors.add(values.get('name'), 'name', 'preencha o nome (ou a razão social).');

      let kind = parseKind(text(values, 'kind'));
      if (kind === 'invalid') {
        errors.add(values.get('kind'), 'kind', 'tipo de pessoa inválido. Use Física, Jurídica ou Estrangeiro.');
        kind = undefined;
      }

      let document: PartyDocument | undefined;
      let key: string | null = null;
      const rawDocument = text(values, 'document');
      let keyLabel = 'CPF/CNPJ';
      if (rawDocument !== undefined) {
        const candidate = restoreLeadingZeros(rawDocument);
        keyLabel = documentLabelFor(candidate, kind);
        const inferred: PartyKind = kind ?? (keyLabel === 'CNPJ' ? 'pj' : 'pf');
        try {
          document = parsePartyDocument(inferred, candidate);
          kind = inferred;
          key = `${document.kind}:${document.value}`;
          keyLabel = document.kind === 'cpf' ? 'CPF' : 'CNPJ';
        } catch (error) {
          const message = error instanceof PartyApiError ? error.message : 'documento inválido.';
          errors.add(values.get('document'), 'document', keyLabel === 'CPF/CNPJ' ? 'CPF ou CNPJ inválido: confira a quantidade de números e o dígito verificador.' : message);
        }
      }
      const finalKind: PartyKind = kind ?? 'pf';

      const input: PartyInput = { kind: finalKind, roles: [role], name: name ?? '' };
      if (document) input.document = document;

      const tradeName = maxLength(values, 'tradeName', errors, 300, 'Nome fantasia');
      if (tradeName) input.tradeName = tradeName;

      const state = text(values, 'state')?.toUpperCase();
      if (state !== undefined && !isUf(state)) errors.add(values.get('state'), 'state', `UF inválida ("${state}"). Use a sigla do estado, como SP.`);

      const ie = text(values, 'stateRegistration');
      if (ie !== undefined) {
        try {
          Object.assign(input, parseStateRegistration(ie, state));
          input.taxpayerIndicator = input.stateRegistration === 'ISENTO' ? 'isento' : 'contribuinte';
        } catch (error) {
          errors.add(values.get('stateRegistration'), 'stateRegistration', error instanceof PartyApiError ? error.message : 'inscrição estadual inválida.');
        }
      }

      const email = text(values, 'email');
      if (email !== undefined) {
        if (!EMAIL.test(email) || email.length > 320) errors.add(values.get('email'), 'email', `e-mail inválido ("${email}"). Confira o endereço.`);
        else input.email = email.toLowerCase();
      }
      const phone = maxLength(values, 'phone', errors, 40, 'Telefone');
      if (phone) input.phone = phone;
      const mobile = maxLength(values, 'mobile', errors, 40, 'Celular');
      if (mobile) input.mobile = mobile;

      const birth = text(values, 'birthDate');
      if (birth !== undefined) {
        const iso = parseDate(birth);
        if (iso === null) errors.add(values.get('birthDate'), 'birthDate', `data inválida ("${birth}"). Use dia/mês/ano, como 15/03/1990.`);
        else input.birthDate = iso;
      }

      const address: PartyAddressInput = { kind: 'principal' };
      let hasAddress = false;
      for (const field of ADDRESS_FIELDS) {
        const value = text(values, field);
        if (value === undefined) continue;
        hasAddress = true;
        if (field === 'postalCode') {
          const digits = value.replace(/\D/gu, '');
          if (!/^\d{8}$/u.test(digits)) errors.add(values.get(field), field, `CEP inválido ("${value}"). Use 8 números, como 01001-000.`);
          else address.postalCode = digits;
        } else if (field === 'state') {
          if (state !== undefined && isUf(state)) address.state = state;
        } else {
          address[field] = value;
        }
      }
      if (hasAddress) input.addresses = [address];

      const notes = maxLength(values, 'notes', errors, 10_000, 'Observações');
      if (notes) input.notes = notes;
      const tags = text(values, 'tags');
      if (tags !== undefined) {
        input.tags = [...new Set(tags.split(/[,;|]/u).map((tag) => tag.trim()).filter((tag) => tag !== ''))];
      }
      const creditLimit = money(values, 'creditLimit', errors);
      if (creditLimit !== undefined) input.creditLimitCents = creditLimit;
      const terms = integer(values, 'paymentTermsDays', errors, 0, 3650, 'prazo de pagamento em dias');
      if (terms !== undefined) input.paymentTermsDays = terms;

      if (errors.list.length === 0 && name !== undefined) {
        // Última conferência: os mesmos limites do repositório (e do banco).
        try {
          normalizePartyInput(input, 'importacao');
        } catch (error) {
          if (!(error instanceof PartiesRepositoryError)) throw error;
          const field = columnFieldOf(error.field);
          errors.add(field ? values.get(field) : undefined, field ?? 'linha', error.message);
        }
      }
      return {
        normalized: errors.list.length === 0 && name !== undefined ? (input as unknown as Record<string, unknown>) : null,
        errors: errors.list,
        key,
        keyLabel,
        keyColumn: values.get('document')?.column ?? null,
      };
    },
  };
}
