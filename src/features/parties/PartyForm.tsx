import { Loader2, MapPin, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";

import { FormSection } from "@/components/ds/FormSection";
import { SidePanel } from "@/components/ds/SidePanel";
import { CnpjLookupField } from "@/components/forms/CnpjLookupField";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { cn } from "@/lib/utils";
import { useCepLookup } from "@/services/hooks/useCepLookup";
import type { CnpjLookupResult } from "@/types/publicApis";
import { BUYER_TYPES, BUYER_TYPE_LABELS, buyerTypeFromLegalNature, looksLikePublicBuyer, needsBuyerType, type BuyerType } from "../../../backend/shared/src/public-buyer";
import { FOREIGN_TAX_ID_ABSENCE_REASONS, type ForeignTaxIdAbsenceReason } from "../../../backend/shared/src/pais-bacen";
import { UFS } from "../../../backend/shared/src/state-registration";
import { FiscalCodeField } from "../catalog/FiscalCodeField";

import {
  PARTY_ROLES,
  duplicateDocumentOf,
  resourceOfRole,
  serverCodeOf,
  type Party,
  type PartyAddressKind,
  type PartyKind,
  type PartyRole,
  type TaxpayerIndicator,
} from "./api";
import { FOREIGN_TAX_ID_REASON_LABELS, KIND_LABELS, ROLE_LABELS } from "./format";
import { usePriceLists, useSalespeople, useSaveParty } from "./hooks";
import {
  emptyAddress,
  emptyContact,
  emptyPartyForm,
  formIndexOfSentAddress,
  isForeignAddress,
  partyFormToCreateBody,
  partyFormToUpdateBody,
  partyToForm,
  validatePartyForm,
  type AddressFormValues,
  type ContactFormValues,
  type PartyFormErrors,
  type PartyFormValues,
} from "./party-form.schema";

export interface PartyFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Papel da tela que abriu o formulário (cliente ou fornecedor). */
  role: PartyRole;
  /** Cadastro a editar; `null` = novo. */
  party: Party | null;
  onSaved?: (party: Party) => void;
  /** "Já existe — Abrir cadastro" (409 de documento duplicado). */
  onOpenExisting?: (id: string) => void;
}

const SELECT_CLASS =
  "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm";

const ADDRESS_KIND_LABELS: Record<PartyAddressKind, string> = {
  principal: "Principal",
  cobranca: "Cobrança",
  entrega: "Entrega",
};

const TAXPAYER_LABELS: Record<TaxpayerIndicator, string> = {
  contribuinte: "Contribuinte do ICMS",
  isento: "Contribuinte isento de inscrição",
  nao_contribuinte: "Não contribuinte",
};

const NEW_TITLES: Record<PartyRole, string> = {
  customer: "Novo cliente",
  supplier: "Novo fornecedor",
  carrier: "Nova transportadora",
};

/** Ordem dos campos para levar o foco ao primeiro erro. */
const FIELD_ORDER = [
  "roles", "name", "document", "foreignTaxId", "foreignTaxIdAbsenceReason", "email", "creditLimit", "paymentTermsDays", "stateRegistration", "stateRegistrationUf", "buyerType",
] as const;

/** Campo de uma pessoa que o servidor recusou (`PARTY_INVALID`, `details.field`), na chave de erro do formulário. */
function partyFieldKeyOf(field: unknown, values: PartyFormValues): string | null {
  if (field === "foreignTaxId" || field === "foreignTaxIdAbsenceReason" || field === "buyerType") return field;
  const match = typeof field === "string" ? /^addresses\[(\d+)\]\.(country|countryBacen|cityIbge)$/u.exec(field) : null;
  if (!match) return null;
  const index = formIndexOfSentAddress(values, Number(match[1]));
  return index === null ? null : `addresses.${index}.${match[2]}`;
}

function formatCep(digits: string): string {
  const d = digits.replace(/\D/gu, "").slice(0, 8);
  return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
}

interface TextFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  hint?: string;
  type?: string;
  inputMode?: "text" | "numeric" | "decimal" | "email" | "tel";
  autoComplete?: string;
  readOnly?: boolean;
  disabled?: boolean;
  maxLength?: number;
  className?: string;
}

function TextField({ id, label, value, onChange, error, hint, type = "text", inputMode, autoComplete, readOnly, disabled, maxLength, className }: TextFieldProps) {
  const describedBy = [hint ? `${id}-ajuda` : null, error ? `${id}-erro` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        inputMode={inputMode}
        autoComplete={autoComplete}
        value={value}
        readOnly={readOnly}
        disabled={disabled}
        maxLength={maxLength}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint ? <p id={`${id}-ajuda`} className="text-xs text-muted-foreground">{hint}</p> : null}
      {error ? <p id={`${id}-erro`} className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}

function SelectField({ id, label, value, onChange, children, error, hint, disabled }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  error?: string;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        className={SELECT_CLASS}
        value={value}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hint ? `${id}-ajuda` : null, error ? `${id}-erro` : null].filter(Boolean).join(" ") || undefined}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
      {hint ? <p id={`${id}-ajuda`} className="text-xs text-muted-foreground">{hint}</p> : null}
      {error ? <p id={`${id}-erro`} className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}

function AddressFields({ baseId, index, address, foreignPerson, errors, onChange, onRemove }: {
  baseId: string;
  index: number;
  address: AddressFormValues;
  /** Pessoa estrangeira: o endereço pede o país mesmo antes de a pessoa trocar a sigla. */
  foreignPerson: boolean;
  errors: PartyFormErrors;
  onChange: (next: AddressFormValues) => void;
  onRemove: () => void;
}) {
  const id = `${baseId}-end-${index}`;
  const cep = useCepLookup((found) => {
    onChange({
      ...address,
      postalCode: formatCep(found.cep),
      street: found.street || address.street,
      district: found.neighborhood || address.district,
      city: found.city || address.city,
      state: found.state || address.state,
      ...(found.ibgeCode ? { cityIbge: found.ibgeCode } : {}),
    });
  });
  const set = (key: keyof AddressFormValues) => (value: string) => onChange({ ...address, [key]: value });
  // ONB-T16: sigla do país e código do Banco Central só para quem mora fora do Brasil (nunca para o endereço brasileiro comum).
  const abroad = foreignPerson || isForeignAddress(address);
  const cepDigits = address.postalCode.replace(/\D/gu, "");
  return (
    <fieldset className="space-y-3 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium text-foreground">
        Endereço {index + 1} · {ADDRESS_KIND_LABELS[address.kind]}
      </legend>
      <SelectField id={`${id}-tipo`} label="Tipo do endereço" value={address.kind} onChange={(value) => onChange({ ...address, kind: value as PartyAddressKind })}>
        {(Object.keys(ADDRESS_KIND_LABELS) as PartyAddressKind[]).map((kind) => (
          <option key={kind} value={kind}>{ADDRESS_KIND_LABELS[kind]}</option>
        ))}
      </SelectField>
      {abroad ? (
        <>
          <TextField
            id={`${id}-pais`}
            label="País (sigla de 2 letras)"
            value={address.country ?? ""}
            onChange={(value) => onChange({ ...address, country: value.toUpperCase() })}
            error={errors[`addresses.${index}.country`]}
            hint="Sigla do país, como US, AR ou PT. Brasil é BR."
            maxLength={2}
            autoComplete="country"
          />
          <FiscalCodeField
            type="pais_bacen"
            label="País (Banco Central)"
            inputId={`${id}-bacen`}
            value={address.countryBacen ?? ""}
            onChange={set("countryBacen")}
            error={errors[`addresses.${index}.countryBacen`]}
            hint="Busque pelo nome do país ou pelo código de 4 dígitos. O Brasil é 1058, só com a sigla BR."
          />
          <TextField id={`${id}-cep`} label="Código postal" value={address.postalCode} onChange={set("postalCode")} autoComplete="postal-code" />
        </>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-cep`}>CEP</Label>
          <div className="flex gap-2">
            <Input
              id={`${id}-cep`}
              inputMode="numeric"
              autoComplete="postal-code"
              value={address.postalCode}
              onChange={(event) => set("postalCode")(event.target.value)}
              onBlur={() => { if (cepDigits.length === 8) set("postalCode")(formatCep(cepDigits)); }}
            />
            <Button
              type="button"
              variant="secondary"
              aria-label="Buscar endereço pelo CEP"
              disabled={cepDigits.length !== 8 || cep.isPending}
              onClick={() => cep.mutate(cepDigits)}
            >
              {cep.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <MapPin className="size-4" aria-hidden="true" />}
            </Button>
          </div>
        </div>
      )}
      <TextField id={`${id}-rua`} label="Rua" value={address.street} onChange={set("street")} autoComplete="address-line1" />
      <div className="grid grid-cols-2 gap-3">
        <TextField id={`${id}-numero`} label="Número" value={address.number} onChange={set("number")} />
        <TextField id={`${id}-complemento`} label="Complemento" value={address.complement} onChange={set("complement")} autoComplete="address-line2" />
      </div>
      <TextField id={`${id}-bairro`} label="Bairro" value={address.district} onChange={set("district")} />
      <div className={cn("grid gap-3", abroad ? "grid-cols-2" : "grid-cols-[1fr_6rem]")}>
        <TextField id={`${id}-cidade`} label="Cidade" value={address.city} onChange={set("city")} autoComplete="address-level2" />
        {abroad ? (
          <TextField id={`${id}-uf`} label="Estado ou região" value={address.state} onChange={set("state")} autoComplete="address-level1" />
        ) : (
          <SelectField id={`${id}-uf`} label="UF" value={address.state} onChange={set("state")}>
            <option value="">—</option>
            {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
          </SelectField>
        )}
      </div>
      {abroad ? null : (
        // FIX-O13 (item 3): o município IBGE que a nota exige; antes só vinha da busca por CNPJ ou CEP (cadastro à mão sem ele).
        <FiscalCodeField
          type="ibge_municipio"
          label="Município (código IBGE)"
          inputId={`${id}-ibge`}
          value={address.cityIbge ?? ""}
          onChange={set("cityIbge")}
          error={errors[`addresses.${index}.cityIbge`]}
          hint="A nota fiscal exige. O CEP preenche; sem CEP, busque pelo nome da cidade (7 dígitos, como 3550308)."
        />
      )}
      <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
        <Trash2 className="mr-1.5 size-4" aria-hidden="true" />
        Remover endereço {index + 1}
      </Button>
    </fieldset>
  );
}

function ContactFields({ baseId, index, contact, errors, onChange, onRemove }: {
  baseId: string;
  index: number;
  contact: ContactFormValues;
  errors: PartyFormErrors;
  onChange: (next: ContactFormValues) => void;
  onRemove: () => void;
}) {
  const id = `${baseId}-contato-${index}`;
  const n = index + 1;
  const set = (key: "name" | "role" | "email" | "phone") => (value: string) => onChange({ ...contact, [key]: value });
  return (
    <fieldset className="space-y-3 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium text-foreground">Contato {n}</legend>
      <TextField id={`${id}-nome`} label={`Nome do contato ${n}`} value={contact.name} onChange={set("name")} error={errors[`contacts.${index}.name`]} />
      <TextField id={`${id}-cargo`} label={`Cargo do contato ${n}`} value={contact.role} onChange={set("role")} />
      <TextField id={`${id}-email`} label={`E-mail do contato ${n}`} type="email" inputMode="email" value={contact.email} onChange={set("email")} error={errors[`contacts.${index}.email`]} />
      <TextField id={`${id}-telefone`} label={`Telefone do contato ${n}`} type="tel" inputMode="tel" value={contact.phone} onChange={set("phone")} />
      <div className="flex items-center gap-2">
        <input
          id={`${id}-cobranca`}
          type="checkbox"
          className="size-4 accent-primary"
          checked={contact.isBilling}
          onChange={(event) => onChange({ ...contact, isBilling: event.target.checked })}
        />
        <Label htmlFor={`${id}-cobranca`}>{`Contato de cobrança (contato ${n})`}</Label>
      </div>
      <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
        <Trash2 className="mr-1.5 size-4" aria-hidden="true" />
        Remover contato {n}
      </Button>
    </fieldset>
  );
}

/** F2-FIX13: campos do cadastro de pessoa que podem ficar no rascunho do navegador (nenhum identifica alguém). */
const PARTY_DRAFT_SAVED_FIELDS = [
  "kind", "roles", "active", "defaultPriceListId", "defaultSalespersonId", "paymentTermsDays", "taxpayerIndicator", "stateRegistrationUf",
] as const satisfies readonly (keyof PartyFormValues)[];

/** Mensagem de erro do servidor que não é de um campo. */
function serverAlertOf(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.httpStatus === 403) return "Seu perfil não permite salvar este cadastro com esses papéis. Peça a quem administra a empresa.";
    if (error.code === "network" || error.code === "timeout") return "Sem resposta do servidor. Confira a internet e tente de novo: nada será gravado em dobro.";
    return error.message;
  }
  return "Não foi possível salvar agora. Tente de novo em instantes.";
}

/**
 * F2-G1 — formulário de cliente, fornecedor ou transportadora num painel lateral, com as seções
 * Dados, Endereços (CEP preenche), Contatos (contato de cobrança), Comercial e Fiscal. CNPJ
 * preenche pelo backend; 409 de duplicado oferece abrir o cadastro existente.
 */
export function PartyForm({ open, onOpenChange, role, party, onSaved, onOpenExisting }: PartyFormProps) {
  const baseId = useId().replace(/:/gu, "");
  const ids = {
    roles: `${baseId}-papeis`,
    name: `${baseId}-nome`,
    tradeName: `${baseId}-fantasia`,
    document: `${baseId}-documento`,
    foreignTaxId: `${baseId}-nif`,
    foreignTaxIdAbsenceReason: `${baseId}-nif-motivo`,
    email: `${baseId}-email`,
    phone: `${baseId}-telefone`,
    mobile: `${baseId}-celular`,
    birthDate: `${baseId}-nascimento`,
    tags: `${baseId}-etiquetas`,
    notes: `${baseId}-observacoes`,
    priceList: `${baseId}-tabela`,
    salesperson: `${baseId}-vendedor`,
    paymentTermsDays: `${baseId}-prazo`,
    creditLimit: `${baseId}-limite`,
    taxpayer: `${baseId}-contribuinte`,
    stateRegistration: `${baseId}-ie`,
    stateRegistrationUf: `${baseId}-ie-uf`,
    municipalRegistration: `${baseId}-im`,
    buyerType: `${baseId}-comprador`,
  };
  const { can } = useAccess();
  const initial = useMemo(() => (party ? partyToForm(party) : emptyPartyForm(role)), [party, role]);
  const draft = useDraftForm<PartyFormValues>({
    formKey: party ? `parties:editar:${party.id}` : `parties:novo:${role}`,
    initial,
    active: open,
    // LGPD: documento, nascimento e observações não ficam no rascunho do navegador.
    sensitiveFields: ["document", "birthDate", "notes"],
    // F2-FIX13 (LGPD): lista fechada — só o que não identifica a pessoa vai para o localStorage (nome,
    // e-mail, telefones, endereços, contatos, inscrições, etiquetas e limite nunca).
    savedFields: PARTY_DRAFT_SAVED_FIELDS,
  });
  const { values, setValues } = draft;
  const [errors, setErrors] = useState<PartyFormErrors>({});
  const [alert, setAlert] = useState<ReactNode>(null);
  const keeper = useMemo(() => createIdempotencyKeeper("pessoa"), []);
  const save = useSaveParty();
  // FIX-J2: as duas listas abrem para quem vê vendas ou produtos; para os outros não são pedidas e o motivo aparece no lugar.
  const access = useAccess();
  const canCommercial = access.can("sales") || access.can("products");
  const priceLists = usePriceLists(open && canCommercial);
  const salespeople = useSalespeople(open && canCommercial);

  // Ao (re)abrir, começa sem erros antigos.
  useEffect(() => {
    if (open) {
      setErrors({});
      setAlert(null);
    }
  }, [open]);

  // O campo de CNPJ (F1) não recebe aria-*: o estado de erro é posto direto no elemento.
  useEffect(() => {
    if (values.kind !== "pj") return;
    const element = document.getElementById(ids.document);
    if (!element) return;
    if (errors.document) {
      element.setAttribute("aria-invalid", "true");
      element.setAttribute("aria-describedby", `${ids.document}-erro`);
    } else {
      element.removeAttribute("aria-invalid");
      element.removeAttribute("aria-describedby");
    }
  }, [errors.document, values.kind, ids.document]);

  function update<K extends keyof PartyFormValues>(key: K, value: PartyFormValues[K]) {
    setValues((current) => ({ ...current, [key]: value }));
    if (errors[key as string]) setErrors((current) => ({ ...current, [key as string]: undefined }));
  }

  function canUseRole(target: PartyRole): boolean {
    // Novo: criar no recurso do papel. Edição (inclusive papel ganho): editar nele (F2-B3).
    return can(resourceOfRole(target), party ? "edit" : "create");
  }

  /** Escolher o motivo de não ter o NIF troca o NIF (nunca os dois); voltar a "Tenho o NIF" libera o campo. */
  function chooseAbsenceReason(value: string) {
    const reason = (FOREIGN_TAX_ID_ABSENCE_REASONS as readonly string[]).includes(value) ? (value as ForeignTaxIdAbsenceReason) : "";
    setValues((current) => ({ ...current, foreignTaxIdAbsenceReason: reason, ...(reason ? { foreignTaxId: "" } : {}) }));
    setErrors((current) => ({ ...current, foreignTaxId: undefined, foreignTaxIdAbsenceReason: undefined }));
  }

  function changeAddress(index: number, next: AddressFormValues) {
    setValues((current) => ({ ...current, addresses: current.addresses.map((item, i) => (i === index ? next : item)) }));
    setErrors((current) => ({ ...current, [`addresses.${index}.country`]: undefined, [`addresses.${index}.countryBacen`]: undefined, [`addresses.${index}.cityIbge`]: undefined }));
  }

  function toggleRole(target: PartyRole, checked: boolean) {
    const roles = checked ? [...new Set([...values.roles, target])] : values.roles.filter((item) => item !== target);
    update("roles", PARTY_ROLES.filter((item) => roles.includes(item)));
  }

  function applyCnpj(found: CnpjLookupResult) {
    setValues((current) => {
      const principalIndex = current.addresses.findIndex((address) => address.kind === "principal");
      const base = principalIndex >= 0 ? current.addresses[principalIndex]! : emptyAddress("principal");
      const address: AddressFormValues = {
        ...base,
        postalCode: found.cep ? formatCep(found.cep) : base.postalCode,
        street: found.logradouro ?? base.street,
        number: found.numero ?? base.number,
        complement: found.complemento ?? base.complement,
        district: found.bairro ?? base.district,
        city: found.municipio ?? base.city,
        state: found.uf ?? base.state,
        ...(found.codigoMunicipioIbge ? { cityIbge: found.codigoMunicipioIbge } : {}),
      };
      const addresses = [...current.addresses];
      if (principalIndex >= 0) addresses[principalIndex] = address;
      else addresses.unshift(address);
      return {
        ...current,
        name: found.razaoSocial || current.name,
        tradeName: found.nomeFantasia ?? current.tradeName,
        email: current.email || found.email || "",
        phone: current.phone || found.telefone || "",
        // R27 (P9): a natureza jurídica do CNPJ responde sozinha; a escolha da pessoa vale mais.
        buyerType: current.buyerType || (buyerTypeFromLegalNature(found.naturezaJuridica ?? found.legalNature, found.uf) ?? ""),
        addresses,
      };
    });
  }

  function focusFirstError(found: PartyFormErrors) {
    const key = FIELD_ORDER.find((field) => found[field]) ?? Object.keys(found)[0];
    if (!key) return;
    const contact = /^contacts\.(\d+)\.(name|email)$/u.exec(key);
    const address = /^addresses\.(\d+)\.(country|countryBacen|cityIbge)$/u.exec(key);
    const elementId = contact
      ? `${baseId}-contato-${contact[1]}-${contact[2] === "name" ? "nome" : "email"}`
      : address
        ? `${baseId}-end-${address[1]}-${address[2] === "country" ? "pais" : address[2] === "cityIbge" ? "ibge" : "bacen"}`
        : (ids as Record<string, string>)[key === "stateRegistrationUf" ? "stateRegistrationUf" : key];
    if (!elementId) return;
    const element = document.getElementById(elementId);
    element?.scrollIntoView?.({ block: "center" });
    element?.focus();
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (save.isPending) return;
    setAlert(null);
    const found = validatePartyForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      focusFirstError(found);
      return;
    }
    const body = party
      ? partyFormToUpdateBody(values)
      : partyFormToCreateBody(values, keeper.keyFor(JSON.stringify(partyFormToUpdateBody(values))));
    save.mutate(
      { ...(party ? { id: party.id } : {}), body },
      {
        onSuccess: (saved) => {
          keeper.reset();
          draft.clearOnSave();
          onSaved?.(saved);
          onOpenChange(false);
        },
        onError: (error) => {
          const duplicate = duplicateDocumentOf(error);
          if (duplicate?.kind === "duplicate") {
            setAlert(
              <div className="space-y-2">
                <p>Já existe um cadastro com este documento{duplicate.existingName ? `: ${duplicate.existingName}` : ""}.</p>
                {onOpenExisting ? (
                  <Button type="button" variant="outline" size="sm" onClick={() => onOpenExisting(duplicate.existingId)}>
                    Abrir cadastro
                  </Button>
                ) : null}
              </div>,
            );
            return;
          }
          if (duplicate?.kind === "unavailable") {
            setAlert(<p>{duplicate.message}</p>);
            return;
          }
          const code = serverCodeOf(error);
          const message = error instanceof ApiError ? error.message : "";
          if (code === "PARTY_DOCUMENT_INVALID") {
            setErrors({ document: message || "Documento inválido." });
            focusFirstError({ document: "x" });
            return;
          }
          if (code === "PARTY_IE_INVALID") {
            setErrors({ stateRegistration: message || "Inscrição estadual inválida para a UF." });
            focusFirstError({ stateRegistration: "x" });
            return;
          }
          if (code === "PARTY_INVALID") {
            // ONB-T16: o servidor diz qual campo recusou (`details.field`): o erro vai para ele, com o foco.
            const key = partyFieldKeyOf(error instanceof ApiError ? error.details?.field : undefined, values);
            if (key) {
              setErrors({ [key]: message || "Valor inválido." });
              focusFirstError({ [key]: "x" });
              return;
            }
          }
          if (code === "PARTY_ROLE_REQUIRED") {
            setErrors({ roles: message || "Marque ao menos um papel." });
            return;
          }
          setAlert(<p>{serverAlertOf(error)}</p>);
        },
      },
    );
  }

  const title = party ? `Editar ${party.name}` : NEW_TITLES[role];
  const formId = `${baseId}-form`;
  const askBuyerType = needsBuyerType({ kind: values.kind, name: values.name, buyerType: values.buyerType || null });
  const documentLabel = values.kind === "pj" ? "CNPJ" : "CPF";

  return (
    <>
      <SidePanel
        open={open}
        onOpenChange={(next) => {
          if (next) onOpenChange(true);
          else draft.requestClose(() => onOpenChange(false));
        }}
        title={title}
        // F2-J1: começa pelo Nome (digitar logo ao abrir, como nos demais formulários).
        initialFocusId={ids.name}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => draft.requestClose(() => onOpenChange(false))}>
              Cancelar
            </Button>
            <Button type="submit" form={formId} disabled={save.isPending}>
              {save.isPending ? <Loader2 className="mr-1.5 size-4 animate-spin" aria-hidden="true" /> : null}
              Salvar
            </Button>
          </>
        }
      >
        <form id={formId} noValidate onSubmit={handleSubmit} className="space-y-4">
          <DraftRestoredNotice form={draft} />
          {alert ? (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-foreground">
              {alert}
            </div>
          ) : null}

          <FormSection title="Dados">
            <fieldset className="space-y-2" aria-describedby={errors.roles ? `${ids.roles}-erro` : undefined}>
              <legend className="text-sm font-medium text-foreground">Papéis</legend>
              <div className="flex flex-wrap gap-4" id={ids.roles} tabIndex={-1}>
                {PARTY_ROLES.map((item) => {
                  const checkboxId = `${baseId}-papel-${item}`;
                  const checked = values.roles.includes(item);
                  return (
                    <div key={item} className="flex items-center gap-2">
                      <input
                        id={checkboxId}
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={checked}
                        disabled={!checked && !canUseRole(item)}
                        onChange={(event) => toggleRole(item, event.target.checked)}
                      />
                      <Label htmlFor={checkboxId}>{ROLE_LABELS[item]}</Label>
                    </div>
                  );
                })}
              </div>
              {errors.roles ? <p id={`${ids.roles}-erro`} className="text-sm text-destructive">{errors.roles}</p> : null}
            </fieldset>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">Tipo</legend>
              <div className="flex flex-wrap gap-4">
                {(Object.keys(KIND_LABELS) as PartyKind[]).map((kind) => {
                  const radioId = `${baseId}-tipo-${kind}`;
                  return (
                    <div key={kind} className="flex items-center gap-2">
                      <input
                        id={radioId}
                        type="radio"
                        name={`${baseId}-tipo`}
                        className="size-4 accent-primary"
                        checked={values.kind === kind}
                        disabled={values.documentLocked}
                        onChange={() => update("kind", kind)}
                      />
                      <Label htmlFor={radioId}>{KIND_LABELS[kind]}</Label>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <TextField id={ids.name} label="Nome" value={values.name} onChange={(value) => update("name", value)} error={errors.name}
              hint={askBuyerType && looksLikePublicBuyer(values.name) ? "Parece um órgão público: responda o tipo de comprador na parte Fiscal." : values.kind === "pj" ? "Razão social, como no CNPJ." : undefined} autoComplete="off" />
            {values.kind !== "pf" ? (
              <TextField id={ids.tradeName} label="Nome fantasia" value={values.tradeName} onChange={(value) => update("tradeName", value)} />
            ) : null}

            {values.kind === "pj" && !values.documentLocked ? (
              <div className="space-y-1.5">
                <Label htmlFor={ids.document}>CNPJ</Label>
                <CnpjLookupField
                  id={ids.document}
                  value={values.document}
                  onChange={(value) => update("document", value)}
                  onResolved={applyCnpj}
                />
                <p className="text-xs text-muted-foreground">Digite o CNPJ e toque na lupa para preencher pelos dados públicos.</p>
                {errors.document ? <p id={`${ids.document}-erro`} className="text-sm text-destructive">{errors.document}</p> : null}
              </div>
            ) : null}
            {values.kind === "estrangeiro" ? (
              <fieldset className="space-y-3">
                <legend className="text-sm font-medium text-foreground">Identificação fiscal no exterior</legend>
                <TextField
                  id={ids.foreignTaxId}
                  label="NIF (identificação fiscal no exterior)"
                  value={values.foreignTaxId}
                  onChange={(value) => update("foreignTaxId", value)}
                  error={errors.foreignTaxId}
                  disabled={values.foreignTaxIdAbsenceReason !== ""}
                  maxLength={40}
                  autoComplete="off"
                  hint="Número de identificação fiscal do país da pessoa. Se ela não tem, escolha o motivo abaixo."
                />
                <SelectField
                  id={ids.foreignTaxIdAbsenceReason}
                  label="Motivo de não ter o NIF"
                  value={values.foreignTaxIdAbsenceReason}
                  onChange={chooseAbsenceReason}
                  error={errors.foreignTaxIdAbsenceReason}
                >
                  <option value="">Tenho o NIF</option>
                  {FOREIGN_TAX_ID_ABSENCE_REASONS.map((reason) => <option key={reason} value={reason}>{FOREIGN_TAX_ID_REASON_LABELS[reason]}</option>)}
                </SelectField>
              </fieldset>
            ) : null}
            {values.kind !== "estrangeiro" && (values.kind === "pf" || values.documentLocked) ? (
              <TextField
                id={ids.document}
                label={documentLabel}
                value={values.document}
                onChange={(value) => update("document", value)}
                error={errors.document}
                inputMode={values.kind === "pf" ? "numeric" : "text"}
                readOnly={values.documentLocked}
                hint={values.documentLocked ? "Você vê o documento com máscara. Quem pode editar o cadastro vê e altera o documento inteiro." : undefined}
              />
            ) : null}

            <TextField id={ids.email} label="E-mail" type="email" inputMode="email" autoComplete="email" value={values.email} onChange={(value) => update("email", value)} error={errors.email} />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField id={ids.phone} label="Telefone" type="tel" inputMode="tel" value={values.phone} onChange={(value) => update("phone", value)} />
              <TextField id={ids.mobile} label="Celular" type="tel" inputMode="tel" value={values.mobile} onChange={(value) => update("mobile", value)} />
            </div>
            {values.kind === "pf" ? (
              <TextField id={ids.birthDate} label="Data de nascimento" type="date" value={values.birthDate} onChange={(value) => update("birthDate", value)} />
            ) : null}
            <TextField id={ids.tags} label="Etiquetas" value={values.tags} onChange={(value) => update("tags", value)} hint="Separe por vírgula. Ex.: atacado, vip" />
            <div className="space-y-1.5">
              <Label htmlFor={ids.notes}>Observações</Label>
              <Textarea id={ids.notes} value={values.notes} rows={3} onChange={(event) => update("notes", event.target.value)} />
            </div>
            <div className="flex items-center gap-2">
              <input
                id={`${baseId}-ativo`}
                type="checkbox"
                className="size-4 accent-primary"
                checked={values.active}
                onChange={(event) => update("active", event.target.checked)}
              />
              <Label htmlFor={`${baseId}-ativo`}>Cadastro ativo</Label>
            </div>
          </FormSection>

          <FormSection title="Endereços" description="Principal, de cobrança e de entrega. O CEP preenche rua, bairro e cidade.">
            {values.addresses.map((address, index) => (
              <AddressFields
                key={address.id ?? `novo-${index}`}
                baseId={baseId}
                index={index}
                address={address}
                foreignPerson={values.kind === "estrangeiro"}
                errors={errors}
                onChange={(next) => changeAddress(index, next)}
                onRemove={() => update("addresses", values.addresses.filter((_, i) => i !== index))}
              />
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => update("addresses", [...values.addresses, emptyAddress(values.addresses.length === 0 ? "principal" : "entrega", values.kind === "estrangeiro" ? "" : "BR")])}
            >
              <Plus className="mr-1.5 size-4" aria-hidden="true" />
              Adicionar endereço
            </Button>
          </FormSection>

          <FormSection title="Contatos" description="Pessoas da empresa com quem você fala. Marque quem recebe as cobranças.">
            {values.contacts.map((contact, index) => (
              <ContactFields
                key={contact.id ?? `novo-${index}`}
                baseId={baseId}
                index={index}
                contact={contact}
                errors={errors}
                onChange={(next) => update("contacts", values.contacts.map((item, i) => (i === index ? next : item)))}
                onRemove={() => update("contacts", values.contacts.filter((_, i) => i !== index))}
              />
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => update("contacts", [...values.contacts, emptyContact()])}>
              <Plus className="mr-1.5 size-4" aria-hidden="true" />
              Adicionar contato
            </Button>
          </FormSection>

          <FormSection title="Comercial">
            {!canCommercial || priceLists.isError ? (
              <p className="text-sm text-muted-foreground">Sem acesso às tabelas de preço: a tabela padrão fica como está.</p>
            ) : (
              <SelectField id={ids.priceList} label="Tabela de preço" value={values.defaultPriceListId} onChange={(value) => update("defaultPriceListId", value)} disabled={priceLists.isPending}>
                <option value="">Padrão da empresa</option>
                {(priceLists.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </SelectField>
            )}
            {!canCommercial || salespeople.isError ? (
              <p className="text-sm text-muted-foreground">Sem acesso à lista de vendedores: o vendedor padrão fica como está.</p>
            ) : (
              <SelectField id={ids.salesperson} label="Vendedor" value={values.defaultSalespersonId} onChange={(value) => update("defaultSalespersonId", value)} disabled={salespeople.isPending}>
                <option value="">Nenhum</option>
                {(salespeople.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </SelectField>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField id={ids.paymentTermsDays} label="Prazo de pagamento (dias)" inputMode="numeric" value={values.paymentTermsDays}
                onChange={(value) => update("paymentTermsDays", value)} error={errors.paymentTermsDays} />
              <TextField id={ids.creditLimit} label="Limite de crédito (R$)" inputMode="decimal" value={values.creditLimit}
                onChange={(value) => update("creditLimit", value)} error={errors.creditLimit} hint="Vazio = sem limite definido." />
            </div>
          </FormSection>

          <FormSection title="Fiscal" description="Usado na nota fiscal (indicador de IE do destinatário).">
            <SelectField id={ids.taxpayer} label="Contribuinte do ICMS" value={values.taxpayerIndicator} onChange={(value) => update("taxpayerIndicator", value as TaxpayerIndicator)}>
              {(Object.keys(TAXPAYER_LABELS) as TaxpayerIndicator[]).map((item) => <option key={item} value={item}>{TAXPAYER_LABELS[item]}</option>)}
            </SelectField>
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <TextField id={ids.stateRegistration} label="Inscrição estadual" value={values.stateRegistration}
                onChange={(value) => update("stateRegistration", value)} error={errors.stateRegistration} hint="Ou ISENTO." />
              <SelectField id={ids.stateRegistrationUf} label="UF da inscrição estadual" value={values.stateRegistrationUf}
                onChange={(value) => update("stateRegistrationUf", value)} error={errors.stateRegistrationUf}>
                <option value="">—</option>
                {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
              </SelectField>
            </div>
            <TextField id={ids.municipalRegistration} label="Inscrição municipal" value={values.municipalRegistration}
              onChange={(value) => update("municipalRegistration", value)} />
            {values.kind === "pj" ? (
              <SelectField id={ids.buyerType} label="Tipo de comprador" value={values.buyerType} onChange={(value) => update("buyerType", value as "" | BuyerType)} error={errors.buyerType}
                hint={askBuyerType && looksLikePublicBuyer(values.name)
                  ? "É um órgão público? Com a cobrança de CBS e IBS, o imposto da venda depende desta resposta. Escolha o tipo para poder vender."
                  : "Com a cobrança de CBS e IBS, a venda para órgão público tem imposto diferente, e a venda para empresa sem esta resposta para e pergunta. A busca pelo CNPJ preenche quando dá."}>
                <option value="">Não respondido</option>
                {BUYER_TYPES.map((item) => <option key={item} value={item}>{BUYER_TYPE_LABELS[item]}</option>)}
              </SelectField>
            ) : null}
          </FormSection>
        </form>
      </SidePanel>
      <DraftFormGuard form={draft} />
    </>
  );
}
