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

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays } from "@/hooks/useBusinessDay";

import { dayForSave } from "../day";
import { useFiscalEstablishments } from "../hooks";

import {
  transportErrorInfo,
  type Manifest,
  type ManifestCargoUnit,
  type ManifestCarrierType,
  type ManifestEmitterType,
  type ManifestInsurance,
  type ManifestInsuranceResponsible,
  type TransportErrorInfo,
} from "./api";
import { useDrivers, usePartyOptions, useSaveManifest, useVehicles } from "./hooks";
import { UFS, centsToInput, ibgeOf, invalidKeys, parseKeys } from "./labels";
import { TransportProblemAlert } from "./shared";

export interface ManifestFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Sem manifesto: cria; com manifesto: altera (com a versão lida). */
  manifest?: Manifest | null | undefined;
  defaultEmitterType?: ManifestEmitterType;
}

const EMITTER_LABEL: Record<ManifestEmitterType, string> = { carga_propria: "Carga própria", prestador_servico: "Prestador de serviço de transporte" };
const CARRIER_LABEL: Record<ManifestCarrierType, string> = { etc: "ETC — empresa de transporte rodoviário de cargas", tac: "TAC — transportador autônomo", ctc: "CTC — cooperativa de transporte" };
const MAX_TRAILERS = 3;

interface Values {
  establishmentId: string;
  emitterType: ManifestEmitterType;
  carrierType: ManifestCarrierType | "";
  laterLoading: boolean;
  startUf: string;
  endUf: string;
  route: string;
  loading: string[];
  unloading: Array<{ city: string; keys: string }>;
  vehicleId: string;
  trailerIds: string[];
  driverIds: string[];
  contractorId: string;
  insuranceResponsible: ManifestInsuranceResponsible;
  insurerName: string;
  insurerCnpj: string;
  policy: string;
  endorsement: string;
  responsibleDocument: string;
  cargoValue: string;
  weight: string;
  unit: ManifestCargoUnit;
  product: string;
  factDate: string;
}

function initialValues(manifest: Manifest | null | undefined, emitterType: ManifestEmitterType, today: string): Values {
  const insurance = manifest?.insurance[0];
  return {
    establishmentId: manifest?.establishmentId ?? "",
    emitterType: manifest?.emitterType ?? emitterType,
    carrierType: manifest?.carrierType ?? "",
    laterLoading: manifest?.laterLoading ?? false,
    startUf: manifest?.startUf ?? "",
    endUf: manifest?.endUf ?? "",
    route: manifest?.route.join(", ") ?? "",
    loading: manifest?.loadingCities.length ? [...manifest.loadingCities] : [""],
    unloading: manifest?.unloading.length
      ? manifest.unloading.map((item) => ({ city: item.cityIbge, keys: [...item.nfeKeys, ...item.cteKeys].join("\n") }))
      : [{ city: "", keys: "" }],
    vehicleId: manifest?.vehicleId ?? "",
    trailerIds: manifest?.trailerIds ?? [],
    driverIds: manifest?.driverIds ?? [],
    contractorId: manifest?.contractorPartyIds[0] ?? "",
    insuranceResponsible: insurance?.responsible ?? "emitente",
    insurerName: insurance?.insurerName ?? "",
    insurerCnpj: insurance?.insurerCnpj ?? "",
    policy: insurance?.policy ?? "",
    endorsement: insurance?.endorsements[0] ?? "",
    responsibleDocument: insurance?.responsibleDocument ?? "",
    cargoValue: manifest ? centsToInput(manifest.cargo.valueCents) : "",
    weight: manifest?.cargo.quantityDec ?? "",
    unit: manifest?.cargo.unit ?? "KG",
    product: manifest?.cargo.predominantProduct ?? "",
    factDate: manifest?.factDate ?? today,
  };
}

type Errors = Partial<Record<string, string>>;

/**
 * F4-M8a — manifesto (origem do MDF-e): percurso, veículo, reboques, condutores, documentos por município de descarga, carga e seguro.
 * O MDF-e não tem imposto. As regras do leiaute (condutor obrigatório, documento em cada município…) voltam do servidor com a fonte.
 * A chave de idempotência é a mesma para o mesmo conteúdo (rede que caiu, clique duplo).
 */
export function ManifestForm({ open, onOpenChange, manifest, defaultEmitterType = "carga_propria" }: ManifestFormProps) {
  const [values, setValues] = useState<Values>(() => initialValues(manifest, defaultEmitterType, ""));
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [keeper] = useState(() => createIdempotencyKeeper("manifesto"));
  const busyRef = useRef(false);
  const establishments = useFiscalEstablishments(open);
  const tractors = useVehicles({ kind: "tracao", active: true, enabled: open });
  const trailers = useVehicles({ kind: "reboque", active: true, enabled: open });
  const drivers = useDrivers(open);
  const parties = usePartyOptions(open && values.emitterType === "prestador_servico");
  const save = useSaveManifest();
  const editing = Boolean(manifest);
  const patch = (next: Partial<Values>) => setValues((current) => ({ ...current, ...next }));

  const active = (establishments.data ?? []).filter((item) => item.active);
  const establishmentId = values.establishmentId || (active.length === 1 ? active[0]!.id : "");
  // FUSO-3: a data do fato nasce no dia do ESTABELECIMENTO escolhido e acompanha a troca dele e a virada do dia até a pessoa mudá-la
  // (nunca em edição). Com mais de um estabelecimento e nenhum escolhido, ainda não há dia a sugerir.
  const day = useBusinessDay({ timeZone: active.find((item) => item.id === establishmentId)?.timeZone });
  useSeedDays(day, setValues, ["factDate"], { enabled: !manifest });
  const provider = values.emitterType === "prestador_servico";
  const docModel = provider ? "cte" : "nfe";
  const docLabel = provider ? "CT-e" : "NF-e";
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const next: Errors = {};
    const loading = values.loading.map((city) => ibgeOf(city));
    const unloading = values.unloading.map((item) => ({ city: ibgeOf(item.city), keys: parseKeys(item.keys) }));
    const route = values.route.split(/[\s,;]+/u).map((uf) => uf.trim().toUpperCase()).filter((uf) => uf !== "");
    const cargoValue = parseMoneyCents(values.cargoValue);
    const quantity = parseQuantity(values.weight);
    if (!editing && !establishmentId) next.establishmentId = "Escolha o estabelecimento que emite.";
    if (!values.startUf) next.startUf = "Escolha a UF de início.";
    if (!values.endUf) next.endUf = "Escolha a UF de fim.";
    if (route.some((uf) => !(UFS as readonly string[]).includes(uf))) next.route = "Use siglas de UF separadas por vírgula (ex.: MG, SP).";
    loading.forEach((city, index) => { if (!city) next[`loading-${index}`] = "Informe o município de carregamento (código IBGE de 7 dígitos)."; });
    unloading.forEach((item, index) => {
      if (!item.city) next[`unloading-${index}`] = "Informe o município de descarga (código IBGE de 7 dígitos).";
      // FIX-O9 (14): com o carregamento posterior o campo das chaves some — o que ficou digitado nele é ignorado, nunca bloqueia.
      if (values.laterLoading) return;
      const wrong = invalidKeys(item.keys, docModel);
      if (item.keys.length === 0) next[`keys-${index}`] = `Informe ao menos um ${docLabel} no município de descarga ${index + 1}.`;
      else if (wrong.length > 0) next[`keys-${index}`] = `A chave ${wrong[0]} não é uma chave de ${docLabel} válida (confira as 44 posições e o dígito verificador).`;
    });
    if (!values.vehicleId) next.vehicleId = "Escolha o veículo de tração.";
    if (cargoValue === null || cargoValue <= 0) next.cargoValue = "Informe o valor da carga.";
    if (quantity === null) next.weight = "Informe o peso bruto da carga (maior que zero, até 4 casas).";
    if (values.trailerIds.length > MAX_TRAILERS) next.trailerIds = `O MDF-e aceita até ${MAX_TRAILERS} reboques.`;
    setErrors(next);
    if (Object.keys(next).length > 0 || cargoValue === null || quantity === null) return;

    const insurance: ManifestInsurance[] = provider || values.insurerName.trim() || values.policy.trim()
      ? [{
        responsible: values.insuranceResponsible,
        responsibleDocument: values.insuranceResponsible === "contratante" && values.responsibleDocument.trim() ? values.responsibleDocument.trim() : null,
        insurerName: values.insurerName.trim() || null,
        insurerCnpj: values.insurerCnpj.trim() || null,
        policy: values.policy.trim() || null,
        endorsements: values.endorsement.trim() ? [values.endorsement.trim()] : [],
      }, ...(manifest?.insurance.slice(1) ?? [])]
      : [];
    const fields = {
      emitterType: values.emitterType,
      carrierType: provider && values.carrierType ? values.carrierType : null,
      laterLoading: !provider && values.laterLoading,
      startUf: values.startUf,
      endUf: values.endUf,
      route,
      loadingCities: loading.flatMap((city) => (city ? [city] : [])),
      unloading: unloading.map((item) => ({
        cityIbge: item.city ?? "", cteKeys: provider && !values.laterLoading ? item.keys : [], nfeKeys: !provider && !values.laterLoading ? item.keys : [],
      })),
      vehicleId: values.vehicleId,
      trailerIds: values.trailerIds,
      driverIds: values.driverIds,
      contractorPartyIds: values.contractorId ? [values.contractorId, ...(manifest?.contractorPartyIds.slice(1) ?? [])] : [],
      cargo: { valueCents: cargoValue, quantityDec: quantity, unit: values.unit, predominantProduct: values.product.trim() || null, cargoType: manifest?.cargo.cargoType ?? null, ncm: manifest?.cargo.ncm ?? null },
      insurance,
      factDate: manifest ? values.factDate : dayForSave(values.factDate, day),
    };

    busyRef.current = true;
    setProblem(null);
    try {
      if (manifest) {
        await save.mutateAsync({ id: manifest.id, body: { ...fields, expectedRowVersion: manifest.rowVersion, idempotencyKey: keeper.keyFor(JSON.stringify({ id: manifest.id, fields })) } });
      } else {
        await save.mutateAsync({ body: { ...fields, establishmentId, idempotencyKey: keeper.keyFor(JSON.stringify({ establishmentId, fields })) } });
      }
      keeper.reset();
      onOpenChange(false);
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  const ufSelect = (label: string, key: "startUf" | "endUf") => (
    <div className="space-y-1">
      <Field label={label}>
        <NativeSelect value={values[key]} onChange={(event) => patch({ [key]: event.target.value })} aria-invalid={errors[key] ? true : undefined}>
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
          <DialogTitle>{editing ? "Editar manifesto" : "Novo manifesto"}</DialogTitle>
          <DialogDescription>O manifesto é a operação de origem do MDF-e: percurso, veículo, condutores e os documentos de cada descarga. O MDF-e não tem imposto.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} noValidate className="space-y-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-2">
            {editing ? null : (
              <div className="space-y-1">
                <Field label="Estabelecimento">
                  <NativeSelect value={establishmentId} onChange={(event) => patch({ establishmentId: event.target.value })} aria-invalid={errors.establishmentId ? true : undefined}>
                    <option value="">Escolha o estabelecimento</option>
                    {active.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </NativeSelect>
                </Field>
                <FieldError id="erro-estabelecimento" message={errors.establishmentId} />
              </div>
            )}
            <Field label="Tipo de emissão">
              <NativeSelect value={values.emitterType} disabled={editing} onChange={(event) => patch({ emitterType: event.target.value as ManifestEmitterType })}>
                {(Object.keys(EMITTER_LABEL) as ManifestEmitterType[]).map((type) => <option key={type} value={type}>{EMITTER_LABEL[type]}</option>)}
              </NativeSelect>
            </Field>
            {provider ? (
              <Field label="Tipo de transportador">
                <NativeSelect value={values.carrierType} onChange={(event) => patch({ carrierType: event.target.value as ManifestCarrierType | "" })}>
                  <option value="">Escolha o tipo</option>
                  {(Object.keys(CARRIER_LABEL) as ManifestCarrierType[]).map((type) => <option key={type} value={type}>{CARRIER_LABEL[type]}</option>)}
                </NativeSelect>
              </Field>
            ) : (
              <label className="flex items-center gap-2 self-end pb-2">
                <input type="checkbox" checked={values.laterLoading} onChange={(event) => patch({ laterLoading: event.target.checked })} className="size-4" />
                Carregamento posterior (as NF-e entram depois, por evento)
              </label>
            )}
          </div>

          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="mb-1 font-semibold">Percurso</legend>
            {ufSelect("UF de início", "startUf")}
            {ufSelect("UF de fim", "endUf")}
            <div className="space-y-1 sm:col-span-2">
              <Field label="UFs do percurso (opcional)">
                <Input value={values.route} placeholder="MG, SP" onChange={(event) => patch({ route: event.target.value })} aria-invalid={errors.route ? true : undefined} />
              </Field>
              <FieldError id="erro-percurso" message={errors.route} />
            </div>
            {values.loading.map((city, index) => (
              <div key={`l-${index}`} className="flex items-end gap-2 sm:col-span-2">
                <div className="min-w-0 flex-1">
                  <FiscalCodeField type="ibge_municipio" label={values.loading.length > 1 ? `Município de carregamento ${index + 1} (IBGE)` : "Município de carregamento (IBGE)"} value={city}
                    onChange={(value) => patch({ loading: values.loading.map((item, at) => (at === index ? value : item)) })} {...(errors[`loading-${index}`] ? { error: errors[`loading-${index}`]! } : {})} />
                </div>
                {values.loading.length > 1 ? <Button type="button" variant="ghost" size="icon" aria-label={`Remover município de carregamento ${index + 1}`} onClick={() => patch({ loading: values.loading.filter((_, at) => at !== index) })}><Trash2 aria-hidden="true" /></Button> : null}
              </div>
            ))}
            <div className="sm:col-span-2">
              <Button type="button" size="sm" variant="outline" onClick={() => patch({ loading: [...values.loading, ""] })}><Plus aria-hidden="true" />Adicionar município de carregamento</Button>
            </div>
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="mb-1 font-semibold">Descarga e documentos</legend>
            {values.unloading.map((item, index) => (
              <div key={`u-${index}`} className="space-y-2 rounded-md border border-border p-3">
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <FiscalCodeField type="ibge_municipio" label={`Município de descarga ${index + 1} (IBGE)`} value={item.city}
                      onChange={(value) => patch({ unloading: values.unloading.map((entry, at) => (at === index ? { ...entry, city: value } : entry)) })} {...(errors[`unloading-${index}`] ? { error: errors[`unloading-${index}`]! } : {})} />
                  </div>
                  {values.unloading.length > 1 ? <Button type="button" variant="ghost" size="icon" aria-label={`Remover município de descarga ${index + 1}`} onClick={() => patch({ unloading: values.unloading.filter((_, at) => at !== index) })}><Trash2 aria-hidden="true" /></Button> : null}
                </div>
                {values.laterLoading ? (
                  <p className="text-xs text-muted-foreground">Carregamento posterior: as NF-e entram depois, pelo evento de inclusão.</p>
                ) : (
                  <div className="space-y-1">
                    <Field label={`Chaves d${provider ? "os CT-e" : "as NF-e"} do município ${index + 1} (uma por linha)`}>
                      <Textarea rows={2} value={item.keys} onChange={(event) => patch({ unloading: values.unloading.map((entry, at) => (at === index ? { ...entry, keys: event.target.value } : entry)) })} aria-invalid={errors[`keys-${index}`] ? true : undefined} />
                    </Field>
                    <FieldError id={`erro-chaves-${index}`} message={errors[`keys-${index}`]} />
                  </div>
                )}
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" onClick={() => patch({ unloading: [...values.unloading, { city: "", keys: "" }] })}><Plus aria-hidden="true" />Adicionar município de descarga</Button>
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="mb-1 font-semibold">Veículo e condutores</legend>
            <div className="space-y-1">
              <Field label="Veículo de tração">
                <NativeSelect value={values.vehicleId} onChange={(event) => patch({ vehicleId: event.target.value })} aria-invalid={errors.vehicleId ? true : undefined}>
                  <option value="">Escolha o veículo</option>
                  {(tractors.data ?? []).map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{vehicle.plate}</option>)}
                </NativeSelect>
              </Field>
              <FieldError id="erro-veiculo" message={errors.vehicleId} />
              {tractors.isSuccess && (tractors.data ?? []).length === 0 ? <p className="text-xs text-muted-foreground">Nenhum veículo de tração ativo. Cadastre em Configurações fiscais › Veículos.</p> : null}
            </div>
            {(trailers.data ?? []).length > 0 ? (
              <div role="group" aria-label="Reboques (até 3)" className="flex flex-wrap gap-x-4 gap-y-1">
                {(trailers.data ?? []).map((trailer) => (
                  <label key={trailer.id} className="flex items-center gap-2">
                    <input type="checkbox" className="size-4" checked={values.trailerIds.includes(trailer.id)} onChange={() => patch({ trailerIds: toggle(values.trailerIds, trailer.id) })} />
                    Reboque {trailer.plate}
                  </label>
                ))}
              </div>
            ) : null}
            <FieldError id="erro-reboques" message={errors.trailerIds} />
            <div role="group" aria-label="Condutores" className="space-y-1">
              {(drivers.data ?? []).filter((driver) => driver.active || values.driverIds.includes(driver.id)).map((driver) => (
                <label key={driver.id} className="flex items-center gap-2">
                  <input type="checkbox" className="size-4" checked={values.driverIds.includes(driver.id)} onChange={() => patch({ driverIds: toggle(values.driverIds, driver.id) })} />
                  {driver.name} ({driver.cpfMasked})
                </label>
              ))}
              {drivers.isSuccess && (drivers.data ?? []).length === 0 ? <p className="text-xs text-muted-foreground">Nenhum condutor cadastrado. Cadastre em Configurações fiscais › Condutores.</p> : null}
            </div>
          </fieldset>

          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="mb-1 font-semibold">Carga</legend>
            <div className="space-y-1">
              <Field label="Valor da carga (R$)">
                <Input inputMode="decimal" value={values.cargoValue} onChange={(event) => patch({ cargoValue: event.target.value })} aria-invalid={errors.cargoValue ? true : undefined} />
              </Field>
              <FieldError id="erro-valor-carga" message={errors.cargoValue} />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
              <div className="space-y-1">
                <Field label="Peso bruto">
                  <Input inputMode="decimal" value={values.weight} onChange={(event) => patch({ weight: event.target.value })} aria-invalid={errors.weight ? true : undefined} />
                </Field>
                <FieldError id="erro-peso" message={errors.weight} />
              </div>
              <Field label="Unidade do peso">
                <NativeSelect value={values.unit} onChange={(event) => patch({ unit: event.target.value as ManifestCargoUnit })}>
                  <option value="KG">kg</option>
                  <option value="TON">t</option>
                </NativeSelect>
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label="Produto predominante (opcional)">
                <Input value={values.product} maxLength={120} onChange={(event) => patch({ product: event.target.value })} />
              </Field>
            </div>
          </fieldset>

          {provider ? (
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-1 font-semibold">Contratante e seguro</legend>
              <Field label="Contratante">
                <NativeSelect value={values.contractorId} onChange={(event) => patch({ contractorId: event.target.value })}>
                  <option value="">Escolha a pessoa</option>
                  {(parties.data ?? []).map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Responsável pelo seguro">
                <NativeSelect value={values.insuranceResponsible} onChange={(event) => patch({ insuranceResponsible: event.target.value as ManifestInsuranceResponsible })}>
                  <option value="emitente">Emitente do MDF-e</option>
                  <option value="contratante">Contratante do transporte</option>
                </NativeSelect>
              </Field>
              {values.insuranceResponsible === "contratante" ? (
                <Field label="CPF ou CNPJ do responsável"><Input value={values.responsibleDocument} maxLength={18} onChange={(event) => patch({ responsibleDocument: event.target.value })} /></Field>
              ) : null}
              <Field label="Seguradora"><Input value={values.insurerName} maxLength={30} onChange={(event) => patch({ insurerName: event.target.value })} /></Field>
              <Field label="CNPJ da seguradora"><Input value={values.insurerCnpj} maxLength={18} onChange={(event) => patch({ insurerCnpj: event.target.value })} /></Field>
              <Field label="Número da apólice"><Input value={values.policy} maxLength={20} onChange={(event) => patch({ policy: event.target.value })} /></Field>
              <Field label="Número da averbação"><Input value={values.endorsement} maxLength={40} onChange={(event) => patch({ endorsement: event.target.value })} /></Field>
            </fieldset>
          ) : null}

          <div className="max-w-xs">
            <Field label="Data do fato"><Input type="date" value={values.factDate} onChange={(event) => patch({ factDate: event.target.value })} /></Field>
            {manifest ? null : <BusinessDayNotice day={day} />}
          </div>

          {problem ? <TransportProblemAlert info={problem} /> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
              {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Salvar manifesto
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
