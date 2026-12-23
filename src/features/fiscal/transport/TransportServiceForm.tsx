import { Loader2, Plus, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FiscalCodeField } from "@/features/catalog/FiscalCodeField";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { parseMoneyCents, parseQuantity } from "@/features/sales/sales-form.schema";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { normalizeFiscalCode } from "../../../../backend/shared/src/fiscal-codes";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays } from "@/hooks/useBusinessDay";

import { dayForSave } from "../day";
import { useFiscalEstablishments } from "../hooks";

import {
  transportErrorInfo,
  type TransportErrorInfo,
  type TransportOsService,
  type TransportPartyRole,
  type TransportService,
  type TransportServiceKind,
  type TransportServiceType,
  type TransportTaker,
} from "./api";
import { useAuthorizedNfe, usePartyOptions, useSaveTransportService } from "./hooks";
import {
  CARGO_MEASURE, CARGO_UNIT_KG, KIND_LABEL, OS_SERVICE_LABEL, SERVICE_TYPE_LABEL, TAKER_LABEL, UFS, centsToInput, ibgeOf, invalidKeys, parseKeys,
} from "./labels";
import { TransportProblemAlert } from "./shared";

export interface TransportServiceFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Sem prestação: cria; com prestação: altera (com a versão lida). */
  service?: TransportService | null | undefined;
  defaultKind: TransportServiceKind;
}

type Errors = Partial<Record<string, string>>;

interface Values {
  establishmentId: string;
  kind: TransportServiceKind;
  cfop: string;
  operationNature: string;
  serviceType: TransportServiceType;
  osService: TransportOsService;
  serviceDescription: string;
  startUf: string;
  startCity: string;
  endUf: string;
  endCity: string;
  taker: TransportTaker;
  parties: Partial<Record<TransportPartyRole, string>>;
  serviceValue: string;
  receivable: string;
  components: Array<{ name: string; value: string }>;
  product: string;
  cargoValue: string;
  weight: string;
  keys: string;
  deliveries: Array<{ recipientPartyId: string; value: string; keys: string }>;
  factDate: string;
}

const partyOf = (service: TransportService, role: TransportPartyRole): string => service.parties.find((party) => party.role === role)?.partyId ?? "";

function initialValues(service: TransportService | null | undefined, kind: TransportServiceKind, today: string): Values {
  if (!service) {
    return {
      establishmentId: "", kind, cfop: "", operationNature: "Prestação de serviço de transporte", serviceType: "normal", osService: "transporte_pessoas", serviceDescription: "",
      startUf: "", startCity: "", endUf: "", endCity: "", taker: "remetente", parties: {}, serviceValue: "", receivable: "", components: [], product: "", cargoValue: "", weight: "",
      keys: "", deliveries: [{ recipientPartyId: "", value: "", keys: "" }], factDate: today,
    ...(kind === "pessoas_valores" ? { taker: "outro" as const } : {}),
    };
  }
  return {
    establishmentId: service.establishmentId, kind: service.kind, cfop: service.cfop, operationNature: service.operationNature, serviceType: service.serviceType,
    osService: service.osService ?? "transporte_pessoas", serviceDescription: service.serviceDescription ?? "", startUf: service.startUf, startCity: service.startCityIbge,
    endUf: service.endUf, endCity: service.endCityIbge, taker: service.taker,
    parties: Object.fromEntries(service.parties.map((party) => [party.role, party.partyId])),
    serviceValue: centsToInput(service.serviceValueCents), receivable: centsToInput(service.receivableCents),
    components: service.components.map((component) => ({ name: component.name, value: centsToInput(component.valueCents) })),
    product: service.cargo?.predominantProduct ?? "", cargoValue: service.cargo ? centsToInput(service.cargo.valueCents) : "",
    weight: service.cargo?.quantities[0]?.quantityDec ?? "", keys: service.kind === "carga_simplificado" ? "" : service.transportedKeys.join("\n"),
    deliveries: service.deliveries.length > 0
      ? service.deliveries.map((delivery) => ({ recipientPartyId: delivery.recipientPartyId, value: centsToInput(delivery.valueCents), keys: delivery.transportedKeys.join("\n") }))
      : [{ recipientPartyId: "", value: "", keys: "" }],
    factDate: service.factDate,
  };
}

/**
 * F4-M8a — prestação de transporte (origem do CT-e): remetente, destinatário, tomador, NF-e transportadas (chave colada ou nota do
 * DZ23), componentes do frete e valores. NENHUM imposto é digitado nem mandado: o ICMS e o IBS/CBS são calculados no servidor e
 * aparecem na prévia da emissão. A chave de idempotência é a mesma para o mesmo conteúdo (rede que caiu, clique duplo).
 */
export function TransportServiceForm({ open, onOpenChange, service, defaultKind }: TransportServiceFormProps) {
  const [values, setValues] = useState<Values>(() => initialValues(service, service?.kind ?? defaultKind, ""));
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [keeper] = useState(() => createIdempotencyKeeper("prestacao-transporte"));
  const busyRef = useRef(false);
  const establishments = useFiscalEstablishments(open);
  const parties = usePartyOptions(open);
  const nfe = useAuthorizedNfe(open && values.kind !== "pessoas_valores");
  const save = useSaveTransportService();
  const editing = Boolean(service);
  const patch = (next: Partial<Values>) => setValues((current) => ({ ...current, ...next }));

  const active = (establishments.data ?? []).filter((item) => item.active);
  const establishmentId = values.establishmentId || (active.length === 1 ? active[0]!.id : "");
  // FUSO-3: a data do fato nasce no dia do ESTABELECIMENTO escolhido e acompanha a troca dele e a virada do dia até a pessoa mudá-la
  // (nunca em edição). Com mais de um estabelecimento e nenhum escolhido, ainda não há dia a sugerir.
  const day = useBusinessDay({ timeZone: active.find((item) => item.id === establishmentId)?.timeZone });
  useSeedDays(day, setValues, ["factDate"], { enabled: !service });
  const partyOptions = parties.data ?? [];
  const isOs = values.kind === "pessoas_valores";
  const isSimplified = values.kind === "carga_simplificado";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const next: Errors = {};
    const cfop = normalizeFiscalCode("cfop", values.cfop.trim());
    const startCity = ibgeOf(values.startCity);
    const endCity = ibgeOf(values.endCity);
    const serviceValue = parseMoneyCents(values.serviceValue);
    const receivable = parseMoneyCents(values.receivable);
    const cargoValue = parseMoneyCents(values.cargoValue);
    if (!editing && !establishmentId) next.establishmentId = "Escolha o estabelecimento que emite.";
    if (!cfop) next.cfop = "Informe o CFOP da prestação (4 dígitos).";
    if (!values.startUf) next.startUf = "Escolha a UF de início.";
    if (!startCity) next.startCity = "Informe o município de início (código IBGE de 7 dígitos).";
    if (!values.endUf) next.endUf = "Escolha a UF de fim.";
    if (!endCity) next.endCity = "Informe o município de fim (código IBGE de 7 dígitos).";
    if (!isOs && !values.parties.remetente) next.remetente = "Escolha o remetente.";
    if (!isOs && !values.parties.destinatario) next.destinatario = "Escolha o destinatário.";
    if (values.taker === "outro" && !values.parties.tomador_outro) next.tomador_outro = "Escolha a pessoa que paga o frete.";
    if (values.taker !== "outro" && !values.parties[values.taker]) next.taker = `O tomador é o ${TAKER_LABEL[values.taker].toLowerCase()}: escolha essa pessoa abaixo.`;
    if (serviceValue === null || serviceValue <= 0) next.serviceValue = "Informe o valor do serviço (maior que zero).";
    if (receivable === null || receivable <= 0) next.receivable = "Informe o valor a receber (maior que zero).";
    if (!isOs) {
      if (!values.product.trim()) next.product = "Informe o produto predominante.";
      if (cargoValue === null || cargoValue <= 0) next.cargoValue = "Informe o valor da carga.";
      if (parseQuantity(values.weight) === null) next.weight = "Informe o peso bruto em kg (maior que zero, até 4 casas).";
    }
    if (isOs && values.osService === "excesso_bagagem" && !values.serviceDescription.trim()) next.serviceDescription = "Descreva o serviço (até 30 caracteres).";

    const componentRows = values.components.map((component) => ({ name: component.name.trim(), cents: parseMoneyCents(component.value) }));
    if (componentRows.some((row) => !row.name || row.cents === null)) next.components = "Cada componente do frete precisa de nome (até 15 letras) e valor.";

    let transportedKeys: string[] = [];
    const deliveries: Array<{ recipientPartyId: string; transportedKeys: string[]; valueCents: number }> = [];
    if (isSimplified) {
      values.deliveries.forEach((delivery, index) => {
        const keys = parseKeys(delivery.keys);
        const cents = parseMoneyCents(delivery.value);
        if (!delivery.recipientPartyId || cents === null || cents <= 0 || keys.length === 0) next[`delivery-${index}`] = `Entrega ${index + 1}: escolha o destinatário, informe o valor e as chaves das NF-e.`;
        const wrong = invalidKeys(keys, "nfe");
        if (wrong.length > 0) next[`delivery-keys-${index}`] = `A chave ${wrong[0]} não é uma chave de NF-e válida (confira as 44 posições e o dígito verificador).`;
        deliveries.push({ recipientPartyId: delivery.recipientPartyId, transportedKeys: keys, valueCents: cents ?? 0 });
      });
      transportedKeys = [...new Set(deliveries.flatMap((delivery) => delivery.transportedKeys))];
    } else if (!isOs) {
      transportedKeys = parseKeys(values.keys);
      const wrong = invalidKeys(transportedKeys, "nfe");
      if (transportedKeys.length === 0) next.keys = "Informe ao menos uma NF-e transportada (cole a chave ou escolha uma nota do DZ23).";
      else if (wrong.length > 0) next.keys = `A chave ${wrong[0]} não é uma chave de NF-e válida (confira as 44 posições e o dígito verificador).`;
    }
    setErrors(next);
    if (Object.keys(next).length > 0 || !cfop || !startCity || !endCity || serviceValue === null || receivable === null) return;

    const partyRoles: TransportPartyRole[] = isOs ? ["tomador_outro"] : ["remetente", "destinatario", "expedidor", "recebedor", "tomador_outro"];
    const partyList = partyRoles.flatMap((role) => {
      const partyId = values.parties[role];
      return partyId && (role !== "tomador_outro" || values.taker === "outro") ? [{ partyId, role }] : [];
    });
    const quantity = parseQuantity(values.weight);
    const fields = {
      cfop,
      ...(values.operationNature.trim() ? { operationNature: values.operationNature.trim() } : {}),
      modal: "rodoviario" as const,
      serviceType: values.serviceType,
      osService: isOs ? values.osService : null,
      serviceDescription: isOs && values.serviceDescription.trim() ? values.serviceDescription.trim() : null,
      startUf: values.startUf,
      startCityIbge: startCity,
      endUf: values.endUf,
      endCityIbge: endCity,
      taker: values.taker,
      parties: partyList,
      serviceValueCents: serviceValue,
      receivableCents: receivable,
      components: componentRows.map((row) => ({ name: row.name, valueCents: row.cents ?? 0 })),
      cargo: isOs || quantity === null ? null : { valueCents: cargoValue ?? 0, predominantProduct: values.product.trim(), quantities: [{ unit: CARGO_UNIT_KG, type: CARGO_MEASURE, quantityDec: quantity }] },
      transportedKeys,
      ...(isSimplified ? { deliveries } : {}),
      factDate: service ? values.factDate : dayForSave(values.factDate, day),
    };

    busyRef.current = true;
    setProblem(null);
    try {
      if (service) {
        const body = { ...fields, expectedRowVersion: service.rowVersion, idempotencyKey: keeper.keyFor(JSON.stringify({ id: service.id, fields })) };
        await save.mutateAsync({ id: service.id, body });
      } else {
        const body = { ...fields, kind: values.kind, establishmentId, idempotencyKey: keeper.keyFor(JSON.stringify({ kind: values.kind, establishmentId, fields })) };
        await save.mutateAsync({ body });
      }
      keeper.reset();
      onOpenChange(false);
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  const partySelect = (role: TransportPartyRole, label: string, errorKey: string) => (
    <div className="space-y-1">
      <Field label={label}>
        <NativeSelect value={values.parties[role] ?? ""} onChange={(event) => patch({ parties: { ...values.parties, [role]: event.target.value } })} aria-invalid={errors[errorKey] ? true : undefined}>
          <option value="">Escolha a pessoa</option>
          {partyOptions.map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
        </NativeSelect>
      </Field>
      <FieldError id={`erro-${errorKey}`} message={errors[errorKey]} />
    </div>
  );

  const addKey = (key: string) => patch({ keys: parseKeys(values.keys).includes(key) ? values.keys : [...parseKeys(values.keys), key].join("\n") });
  const ufSelect = (label: string, value: string, key: "startUf" | "endUf") => (
    <div className="space-y-1">
      <Field label={label}>
        <NativeSelect value={value} onChange={(event) => patch({ [key]: event.target.value })} aria-invalid={errors[key] ? true : undefined}>
          <option value="">UF</option>
          {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
        </NativeSelect>
      </Field>
      <FieldError id={`erro-${key}`} message={errors[key]} />
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{editing ? "Editar prestação de transporte" : "Nova prestação de transporte"}</DialogTitle>
          <DialogDescription>Quem transporta o quê, de onde para onde e quanto custa. Os impostos são calculados no servidor e aparecem na prévia, antes de emitir.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} noValidate className="space-y-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-2">
            {editing ? null : (
              <>
                <div className="space-y-1">
                  <Field label="Estabelecimento">
                    <NativeSelect value={establishmentId} onChange={(event) => patch({ establishmentId: event.target.value })} aria-invalid={errors.establishmentId ? true : undefined}>
                      <option value="">Escolha o estabelecimento</option>
                      {active.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </NativeSelect>
                  </Field>
                  <FieldError id="erro-estabelecimento" message={errors.establishmentId} />
                </div>
                <Field label="Tipo de prestação">
                  <NativeSelect value={values.kind} onChange={(event) => { const kind = event.target.value as TransportServiceKind; patch({ kind, taker: kind === "pessoas_valores" ? "outro" : "remetente" }); }}>
                    {(Object.keys(KIND_LABEL) as TransportServiceKind[]).map((kind) => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}
                  </NativeSelect>
                </Field>
              </>
            )}
            <FiscalCodeField type="cfop" label="CFOP" value={values.cfop} onChange={(cfop) => patch({ cfop })} {...(errors.cfop ? { error: errors.cfop } : {})} />
            <Field label="Natureza da operação">
              <Input value={values.operationNature} maxLength={60} onChange={(event) => patch({ operationNature: event.target.value })} />
            </Field>
            <Field label="Tipo de serviço">
              <NativeSelect value={values.serviceType} onChange={(event) => patch({ serviceType: event.target.value as TransportServiceType })}>
                {(Object.keys(SERVICE_TYPE_LABEL) as TransportServiceType[]).map((type) => <option key={type} value={type}>{SERVICE_TYPE_LABEL[type]}</option>)}
              </NativeSelect>
            </Field>
            {isOs ? (
              <>
                <Field label="Serviço do CT-e OS">
                  <NativeSelect value={values.osService} onChange={(event) => patch({ osService: event.target.value as TransportOsService })}>
                    {(Object.keys(OS_SERVICE_LABEL) as TransportOsService[]).map((item) => <option key={item} value={item}>{OS_SERVICE_LABEL[item]}</option>)}
                  </NativeSelect>
                </Field>
                <div className="space-y-1">
                  <Field label="Descrição do serviço">
                    <Input value={values.serviceDescription} maxLength={30} onChange={(event) => patch({ serviceDescription: event.target.value })} aria-invalid={errors.serviceDescription ? true : undefined} />
                  </Field>
                  <FieldError id="erro-descricao" message={errors.serviceDescription} />
                </div>
              </>
            ) : null}
          </div>

          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="mb-1 font-semibold">Trajeto</legend>
            {ufSelect("UF de início", values.startUf, "startUf")}
            <FiscalCodeField type="ibge_municipio" label="Município de início (IBGE)" value={values.startCity} onChange={(startCity) => patch({ startCity })} {...(errors.startCity ? { error: errors.startCity } : {})} />
            {ufSelect("UF de fim", values.endUf, "endUf")}
            <FiscalCodeField type="ibge_municipio" label="Município de fim (IBGE)" value={values.endCity} onChange={(endCity) => patch({ endCity })} {...(errors.endCity ? { error: errors.endCity } : {})} />
          </fieldset>

          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="mb-1 font-semibold">Pessoas</legend>
            {isOs ? null : partySelect("remetente", "Remetente", "remetente")}
            {isOs ? null : partySelect("destinatario", "Destinatário", "destinatario")}
            <div className="space-y-1">
              <Field label="Quem paga o frete (tomador)">
                <NativeSelect value={values.taker} onChange={(event) => patch({ taker: event.target.value as TransportTaker })}>
                  {(Object.keys(TAKER_LABEL) as TransportTaker[]).filter((taker) => !isOs || taker === "outro").map((taker) => <option key={taker} value={taker}>{TAKER_LABEL[taker]}</option>)}
                </NativeSelect>
              </Field>
              <FieldError id="erro-tomador" message={errors.taker} />
            </div>
            {values.taker === "outro" ? partySelect("tomador_outro", "Tomador (outra pessoa)", "tomador_outro") : null}
            {isOs ? null : (
              <details className="sm:col-span-2">
                <summary className="cursor-pointer text-muted-foreground">Expedidor e recebedor (opcional)</summary>
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  {partySelect("expedidor", "Expedidor", "expedidor")}
                  {partySelect("recebedor", "Recebedor", "recebedor")}
                </div>
              </details>
            )}
          </fieldset>

          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="mb-1 font-semibold">Valores do frete</legend>
            <div className="space-y-1">
              <Field label="Valor do serviço (R$)">
                <Input inputMode="decimal" value={values.serviceValue} onChange={(event) => patch({ serviceValue: event.target.value })} aria-invalid={errors.serviceValue ? true : undefined} />
              </Field>
              <FieldError id="erro-valor-servico" message={errors.serviceValue} />
            </div>
            <div className="space-y-1">
              <Field label="Valor a receber (R$)">
                <Input inputMode="decimal" value={values.receivable} onChange={(event) => patch({ receivable: event.target.value })} aria-invalid={errors.receivable ? true : undefined} />
              </Field>
              <FieldError id="erro-valor-receber" message={errors.receivable} />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <p className="text-muted-foreground">Componentes do frete (opcional): frete peso, frete valor, pedágio…</p>
              {values.components.map((component, index) => (
                <div key={index} className="grid grid-cols-[minmax(0,1fr)_7rem_auto] items-end gap-2">
                  <Field label={`Componente ${index + 1}`}>
                    <Input value={component.name} maxLength={15} onChange={(event) => patch({ components: values.components.map((item, at) => (at === index ? { ...item, name: event.target.value } : item)) })} />
                  </Field>
                  <Field label={`Valor ${index + 1} (R$)`}>
                    <Input inputMode="decimal" value={component.value} onChange={(event) => patch({ components: values.components.map((item, at) => (at === index ? { ...item, value: event.target.value } : item)) })} />
                  </Field>
                  <Button type="button" variant="ghost" size="icon" aria-label={`Remover componente ${index + 1}`} onClick={() => patch({ components: values.components.filter((_, at) => at !== index) })}><Trash2 aria-hidden="true" /></Button>
                </div>
              ))}
              <FieldError id="erro-componentes" message={errors.components} />
              <Button type="button" size="sm" variant="outline" onClick={() => patch({ components: [...values.components, { name: "", value: "" }] })}><Plus aria-hidden="true" />Adicionar componente</Button>
            </div>
          </fieldset>

          {isOs ? null : (
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-1 font-semibold">Carga</legend>
              <div className="space-y-1">
                <Field label="Produto predominante">
                  <Input value={values.product} maxLength={60} onChange={(event) => patch({ product: event.target.value })} aria-invalid={errors.product ? true : undefined} />
                </Field>
                <FieldError id="erro-produto" message={errors.product} />
              </div>
              <div className="space-y-1">
                <Field label="Valor da carga (R$)">
                  <Input inputMode="decimal" value={values.cargoValue} onChange={(event) => patch({ cargoValue: event.target.value })} aria-invalid={errors.cargoValue ? true : undefined} />
                </Field>
                <FieldError id="erro-valor-carga" message={errors.cargoValue} />
              </div>
              <div className="space-y-1">
                <Field label="Peso bruto (kg)">
                  <Input inputMode="decimal" value={values.weight} onChange={(event) => patch({ weight: event.target.value })} aria-invalid={errors.weight ? true : undefined} />
                </Field>
                <FieldError id="erro-peso" message={errors.weight} />
              </div>
            </fieldset>
          )}

          {isSimplified ? (
            <fieldset className="space-y-3">
              <legend className="mb-1 font-semibold">Entregas (uma por destinatário)</legend>
              {values.deliveries.map((delivery, index) => (
                <div key={index} className="space-y-2 rounded-md border border-border p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={`Destinatário da entrega ${index + 1}`}>
                      <NativeSelect value={delivery.recipientPartyId} onChange={(event) => patch({ deliveries: values.deliveries.map((item, at) => (at === index ? { ...item, recipientPartyId: event.target.value } : item)) })}>
                        <option value="">Escolha a pessoa</option>
                        {partyOptions.map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                      </NativeSelect>
                    </Field>
                    <Field label={`Valor da entrega ${index + 1} (R$)`}>
                      <Input inputMode="decimal" value={delivery.value} onChange={(event) => patch({ deliveries: values.deliveries.map((item, at) => (at === index ? { ...item, value: event.target.value } : item)) })} />
                    </Field>
                  </div>
                  <Field label={`Chaves das NF-e da entrega ${index + 1}`}>
                    <Textarea rows={2} value={delivery.keys} onChange={(event) => patch({ deliveries: values.deliveries.map((item, at) => (at === index ? { ...item, keys: event.target.value } : item)) })} />
                  </Field>
                  <FieldError id={`erro-entrega-${index}`} message={errors[`delivery-${index}`] ?? errors[`delivery-keys-${index}`]} />
                  {values.deliveries.length > 1 ? (
                    <Button type="button" size="sm" variant="ghost" onClick={() => patch({ deliveries: values.deliveries.filter((_, at) => at !== index) })}><Trash2 aria-hidden="true" />Remover entrega {index + 1}</Button>
                  ) : null}
                </div>
              ))}
              <Button type="button" size="sm" variant="outline" onClick={() => patch({ deliveries: [...values.deliveries, { recipientPartyId: "", value: "", keys: "" }] })}><Plus aria-hidden="true" />Adicionar entrega</Button>
            </fieldset>
          ) : null}

          {isOs || isSimplified ? null : (
            <fieldset className="space-y-2">
              <legend className="mb-1 font-semibold">NF-e transportadas</legend>
              <Field label="Chaves das NF-e transportadas (uma por linha)">
                <Textarea rows={3} value={values.keys} onChange={(event) => patch({ keys: event.target.value })} aria-invalid={errors.keys ? true : undefined} />
              </Field>
              <FieldError id="erro-chaves" message={errors.keys} />
              {(nfe.data ?? []).length > 0 ? (
                <div className="space-y-1">
                  <p className="text-muted-foreground">Ou escolha uma nota autorizada do DZ23:</p>
                  <ul aria-label="NF-e autorizadas do DZ23" className="flex flex-wrap gap-2">
                    {(nfe.data ?? []).filter((note) => note.accessKey !== null).map((note) => (
                      <li key={note.id}>
                        <Button type="button" size="sm" variant="outline" aria-label={`Adicionar NF-e nº ${note.number ?? "sem número"}`} onClick={() => addKey(note.accessKey!)}>
                          <Plus aria-hidden="true" />NF-e nº {note.number ?? "sem número"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </fieldset>
          )}

          <div className="max-w-xs">
            <Field label="Data do fato">
              <Input type="date" value={values.factDate} onChange={(event) => patch({ factDate: event.target.value })} />
            </Field>
            {service ? null : <BusinessDayNotice day={day} />}
          </div>

          {problem ? <TransportProblemAlert info={problem} /> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
              {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Salvar prestação
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
