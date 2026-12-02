/**
 * F2-G1 — valores, validação e conversão do formulário de pessoa (cliente, fornecedor,
 * transportadora) para o corpo da API (`POST|PATCH /api/parties`, F2-B3).
 *
 * O formulário trabalha com texto (o que a pessoa digita); a API recebe centavos inteiros,
 * documento sem máscara e `null` para limpar campo no PATCH. A validação aqui é a primeira
 * barreira (mensagem no campo, sem ida ao servidor); o servidor confere tudo de novo.
 */
import { parseBrazilianNumber, toCents } from "@/lib/money";
import { validateCpfOrCnpj } from "@/services/public-apis/validators.service";

import type { Party, PartyAddressKind, PartyKind, PartyRole, PartyWriteBody, TaxpayerIndicator } from "./api";

export interface AddressFormValues {
  id?: string;
  kind: PartyAddressKind;
  postalCode: string;
  street: string;
  number: string;
  complement: string;
  district: string;
  city: string;
  state: string;
  cityIbge?: string;
}

export interface ContactFormValues {
  id?: string;
  name: string;
  role: string;
  email: string;
  phone: string;
  isBilling: boolean;
}

export interface PartyFormValues {
  kind: PartyKind;
  roles: PartyRole[];
  name: string;
  tradeName: string;
  document: string;
  /** CPF mascarado (a pessoa não vê o CPF inteiro): não é validado nem reenviado. */
  documentLocked: boolean;
  email: string;
  phone: string;
  mobile: string;
  birthDate: string;
  tags: string;
  notes: string;
  active: boolean;
  addresses: AddressFormValues[];
  contacts: ContactFormValues[];
  defaultPriceListId: string;
  defaultSalespersonId: string;
  paymentTermsDays: string;
  creditLimit: string;
  taxpayerIndicator: TaxpayerIndicator;
  stateRegistration: string;
  stateRegistrationUf: string;
  municipalRegistration: string;
}

export type PartyFormErrors = Partial<Record<string, string>>;

export function emptyAddress(kind: PartyAddressKind = "principal"): AddressFormValues {
  return { kind, postalCode: "", street: "", number: "", complement: "", district: "", city: "", state: "" };
}

export function emptyContact(): ContactFormValues {
  return { name: "", role: "", email: "", phone: "", isBilling: false };
}

export function emptyPartyForm(role: PartyRole): PartyFormValues {
  return {
    kind: role === "customer" ? "pf" : "pj",
    roles: [role],
    name: "",
    tradeName: "",
    document: "",
    documentLocked: false,
    email: "",
    phone: "",
    mobile: "",
    birthDate: "",
    tags: "",
    notes: "",
    active: true,
    addresses: [],
    contacts: [],
    defaultPriceListId: "",
    defaultSalespersonId: "",
    paymentTermsDays: "",
    creditLimit: "",
    taxpayerIndicator: "nao_contribuinte",
    stateRegistration: "",
    stateRegistrationUf: "",
    municipalRegistration: "",
  };
}

const CENTS_FORMAT = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function centsToText(cents: number | null | undefined): string {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return "";
  return CENTS_FORMAT.format(cents / 100);
}

function formatDocument(party: Party): string {
  const doc = party.document;
  if (!doc) return "";
  if (doc.masked) return doc.value;
  if (doc.kind === "cpf" && /^\d{11}$/u.test(doc.value)) {
    const v = doc.value;
    return `${v.slice(0, 3)}.${v.slice(3, 6)}.${v.slice(6, 9)}-${v.slice(9, 11)}`;
  }
  if (doc.kind === "cnpj" && doc.value.length === 14) {
    const v = doc.value;
    return `${v.slice(0, 2)}.${v.slice(2, 5)}.${v.slice(5, 8)}/${v.slice(8, 12)}-${v.slice(12, 14)}`;
  }
  return doc.value;
}

export function partyToForm(party: Party): PartyFormValues {
  return {
    kind: party.kind,
    roles: [...party.roles],
    name: party.name,
    tradeName: party.tradeName ?? "",
    document: formatDocument(party),
    documentLocked: party.document?.masked === true,
    email: party.email ?? "",
    phone: party.phone ?? "",
    mobile: party.mobile ?? "",
    birthDate: party.birthDate ?? "",
    tags: party.tags.join(", "),
    notes: party.notes ?? "",
    active: party.active,
    addresses: party.addresses.map((address) => ({
      ...(address.id ? { id: address.id } : {}),
      kind: address.kind,
      postalCode: address.postalCode ?? "",
      street: address.street ?? "",
      number: address.number ?? "",
      complement: address.complement ?? "",
      district: address.district ?? "",
      city: address.city ?? "",
      state: address.state ?? "",
      ...(address.cityIbge ? { cityIbge: address.cityIbge } : {}),
    })),
    contacts: party.contacts.map((contact) => ({
      ...(contact.id ? { id: contact.id } : {}),
      name: contact.name,
      role: contact.role ?? "",
      email: contact.email ?? "",
      phone: contact.phone ?? "",
      isBilling: contact.isBilling === true,
    })),
    defaultPriceListId: party.defaultPriceListId ?? "",
    defaultSalespersonId: party.defaultSalespersonId ?? "",
    paymentTermsDays: party.paymentTermsDays !== undefined ? String(party.paymentTermsDays) : "",
    creditLimit: centsToText(party.creditLimitCents),
    taxpayerIndicator: party.taxpayerIndicator,
    stateRegistration: party.stateRegistration ?? "",
    stateRegistrationUf: party.stateRegistrationUf ?? "",
    municipalRegistration: party.municipalRegistration ?? "",
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;

function documentChars(value: string): string {
  return value.replace(/[^0-9A-Za-z]/gu, "").toUpperCase();
}

function parseMoneyCents(text: string): number | null | "invalid" {
  if (!text.trim()) return null;
  const value = parseBrazilianNumber(text);
  if (!Number.isFinite(value) || value < 0) return "invalid";
  return toCents(value);
}

function parseDays(text: string): number | null | "invalid" {
  if (!text.trim()) return null;
  if (!/^\d+$/u.test(text.trim())) return "invalid";
  const days = Number(text.trim());
  return days <= 3650 ? days : "invalid";
}

/** Erros por campo (`name`, `document`, `contacts.0.email`...). Objeto vazio = pode salvar. */
export function validatePartyForm(values: PartyFormValues): PartyFormErrors {
  const errors: PartyFormErrors = {};
  if (!values.name.trim()) errors.name = "Informe o nome.";
  if (values.roles.length === 0) errors.roles = "Marque ao menos um papel: cliente, fornecedor ou transportadora.";

  const raw = documentChars(values.document);
  if (raw && !values.documentLocked && values.kind !== "estrangeiro") {
    const isCpf = /^\d{11}$/u.test(raw);
    if (values.kind === "pf" && raw.length === 14) {
      errors.document = "Documento de pessoa física usa CPF (11 números). Para CNPJ, escolha Empresa.";
    } else if (values.kind === "pj" && isCpf) {
      errors.document = "Documento de empresa usa CNPJ (14 caracteres). Para CPF, escolha Pessoa física.";
    } else {
      const result = validateCpfOrCnpj(values.document);
      if (!result.valid) errors.document = result.message;
    }
  }

  if (values.email.trim() && !EMAIL_RE.test(values.email.trim())) errors.email = "E-mail em formato inválido.";
  if (values.stateRegistration.trim() && !values.stateRegistrationUf) {
    errors.stateRegistrationUf = "Escolha a UF da inscrição estadual.";
  }
  if (parseMoneyCents(values.creditLimit) === "invalid") errors.creditLimit = "Valor inválido. Use, por exemplo, 1.500,00.";
  if (parseDays(values.paymentTermsDays) === "invalid") errors.paymentTermsDays = "Prazo em dias inteiros (0 a 3650).";

  values.contacts.forEach((contact, index) => {
    if (!contact.name.trim()) errors[`contacts.${index}.name`] = "Informe o nome do contato.";
    if (contact.email.trim() && !EMAIL_RE.test(contact.email.trim())) {
      errors[`contacts.${index}.email`] = "E-mail em formato inválido.";
    }
  });
  return errors;
}

function trimmed(value: string): string | undefined {
  const text = value.trim();
  return text ? text : undefined;
}

function tagsOf(text: string): string[] {
  return [...new Set(text.split(",").map((tag) => tag.trim()).filter(Boolean))];
}

function addressBody(address: AddressFormValues): Record<string, unknown> {
  const body: Record<string, unknown> = { kind: address.kind };
  if (address.id) body.id = address.id;
  const postalCode = address.postalCode.replace(/\D/gu, "");
  if (postalCode) body.postalCode = postalCode;
  for (const key of ["street", "number", "complement", "district", "city", "state"] as const) {
    const value = trimmed(address[key]);
    if (value) body[key] = value;
  }
  if (address.cityIbge) body.cityIbge = address.cityIbge;
  return body;
}

function contactBody(contact: ContactFormValues): Record<string, unknown> {
  const body: Record<string, unknown> = { name: contact.name.trim(), isBilling: contact.isBilling };
  if (contact.id) body.id = contact.id;
  for (const key of ["role", "email", "phone"] as const) {
    const value = trimmed(contact[key]);
    if (value) body[key] = value;
  }
  return body;
}

/** Endereço sem nenhum dado além do tipo não vai para a API. */
function hasAddressData(address: AddressFormValues): boolean {
  return [address.postalCode, address.street, address.number, address.complement, address.district, address.city, address.state]
    .some((value) => value.trim() !== "");
}

const OPTIONAL_TEXT = [
  "tradeName", "email", "phone", "mobile", "birthDate", "notes",
  "stateRegistration", "stateRegistrationUf", "municipalRegistration", "defaultPriceListId", "defaultSalespersonId",
] as const;

function commonBody(values: PartyFormValues, clear: boolean): PartyWriteBody {
  const body: PartyWriteBody = {
    kind: values.kind,
    roles: values.roles,
    name: values.name.trim(),
  };
  if (!values.documentLocked) {
    const document = documentChars(values.document);
    if (document) body.document = document;
    else if (clear) body.document = null;
  }
  body.taxpayerIndicator = values.taxpayerIndicator;
  const tags = tagsOf(values.tags);
  if (tags.length > 0 || clear) body.tags = tags;
  for (const key of OPTIONAL_TEXT) {
    const value = trimmed(values[key]);
    if (value) body[key] = key === "stateRegistrationUf" ? value.toUpperCase() : value;
    else if (clear) body[key] = null;
  }
  const credit = parseMoneyCents(values.creditLimit);
  if (typeof credit === "number") body.creditLimitCents = credit;
  else if (clear) body.creditLimitCents = null;
  const days = parseDays(values.paymentTermsDays);
  if (typeof days === "number") body.paymentTermsDays = days;
  else if (clear) body.paymentTermsDays = null;
  body.active = values.active;
  const addresses = values.addresses.filter(hasAddressData).map(addressBody);
  if (addresses.length > 0 || clear) body.addresses = addresses;
  const contacts = values.contacts.filter((contact) => contact.name.trim()).map(contactBody);
  if (contacts.length > 0 || clear) body.contacts = contacts;
  return body;
}

export function partyFormToCreateBody(values: PartyFormValues, idempotencyKey: string): PartyWriteBody {
  return { idempotencyKey, ...commonBody(values, false) };
}

export function partyFormToUpdateBody(values: PartyFormValues): PartyWriteBody {
  return commonBody(values, true);
}
