import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { transportErrorInfo, type TransportErrorInfo, type Vehicle } from "../../transport/api";
import { usePartyOptions, useSaveVehicle, useVehicles } from "../../transport/hooks";
import { UFS } from "../../transport/labels";
import { TransportProblemAlert } from "../../transport/shared";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "../shared";
import { FIELD_ERROR } from "../text";

const BODY_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["00", "Não aplicável"], ["01", "Aberta"], ["02", "Fechada ou baú"], ["03", "Graneleira"], ["04", "Porta-contêiner"], ["05", "Sider"],
];
const WHEEL_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["01", "Truck"], ["02", "Toco"], ["03", "Cavalo mecânico"], ["04", "VAN"], ["05", "Utilitário"], ["06", "Outros"],
];
const OWNER_TYPES: ReadonlyArray<readonly [Exclude<Vehicle["ownerType"], null>, string]> = [
  ["tac_agregado", "TAC agregado"], ["tac_independente", "TAC independente"], ["outros", "Outros"],
];
const NATIONAL_PLATE = /^[A-Z]{3}[0-9][0-9A-Z][0-9]{2}$/u;
const KIND_LABEL: Record<Vehicle["kind"], string> = { tracao: "Tração", reboque: "Reboque" };

/**
 * F4-M8a — veículos do MDF-e (tração e reboque) do estabelecimento. As regras do leiaute (placa nacional, tara, rodado da tração,
 * capacidade do reboque, proprietário do veículo de terceiro) são conferidas pelo servidor e voltam com a fonte.
 */
export function VehiclesSection({ establishment }: { establishment: SectionEstablishment }) {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const vehicles = useVehicles({ establishmentId: establishment.id });
  const items = vehicles.data ?? [];

  return (
    <SettingsSection id="veiculos" title="Veículos" description={`Veículos de tração e reboques de ${establishment.name}, usados no MDF-e.`}>
      {vehicles.isPending ? <SectionLoading title="Carregando os veículos…" /> : null}
      {vehicles.isError ? <SectionProblem error={vehicles.error} onRetry={() => void vehicles.refetch()} /> : null}
      {vehicles.isSuccess ? (
        <>
          {items.length === 0 ? (
            <div className="space-y-1 text-sm">
              <p className="font-medium">Nenhum veículo cadastrado</p>
              <p className="text-muted-foreground">O MDF-e precisa do veículo de tração. Cadastre abaixo; reboques são opcionais (até 3 por manifesto).</p>
            </div>
          ) : (
            <ul aria-label="Veículos" className="divide-y divide-border rounded-md border border-border">
              {items.map((vehicle) => <VehicleItem key={vehicle.id} vehicle={vehicle} canEdit={canEdit} />)}
            </ul>
          )}
          {canEdit ? <VehicleForm establishmentId={establishment.id} /> : <ReadOnlyNote>Só quem pode editar as configurações fiscais cadastra e desativa veículos.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

function VehicleItem({ vehicle, canEdit }: { vehicle: Vehicle; canEdit: boolean }) {
  const save = useSaveVehicle();
  const [keeper] = useState(() => createIdempotencyKeeper("veiculo"));
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const toggle = async () => {
    setProblem(null);
    try {
      await save.mutateAsync({ id: vehicle.id, body: { active: !vehicle.active, expectedRowVersion: vehicle.rowVersion, idempotencyKey: keeper.keyFor(`${vehicle.id}:${vehicle.rowVersion}:${!vehicle.active}`) } });
      keeper.reset();
    } catch (error) {
      setProblem(transportErrorInfo(error));
    }
  };
  return (
    <li className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-x-2">
          <span className="font-medium tabular-nums">{vehicle.plate}</span>
          <span className="text-muted-foreground">{KIND_LABEL[vehicle.kind]}</span>
          <span className="text-muted-foreground">{vehicle.ownership === "proprio" ? "Próprio" : "De terceiro"}</span>
          {vehicle.active ? null : <span className="text-xs text-muted-foreground">Inativo</span>}
        </div>
        {canEdit ? (
          <Button type="button" size="sm" variant="outline" disabled={save.isPending} aria-label={`${vehicle.active ? "Desativar" : "Ativar"} ${vehicle.plate}`} onClick={() => void toggle()}>
            {vehicle.active ? "Desativar" : "Ativar"}
          </Button>
        ) : null}
      </div>
      {problem ? <TransportProblemAlert info={problem} /> : null}
    </li>
  );
}

type Errors = Partial<Record<"plate" | "tare" | "capacity" | "wheel" | "owner" | "rntrc" | "ownerType", string>>;

function VehicleForm({ establishmentId }: { establishmentId: string }) {
  const save = useSaveVehicle();
  const parties = usePartyOptions();
  const [keeper] = useState(() => createIdempotencyKeeper("veiculo"));
  const busyRef = useRef(false);
  const [kind, setKind] = useState<Vehicle["kind"]>("tracao");
  const [plate, setPlate] = useState("");
  const [renavam, setRenavam] = useState("");
  const [tare, setTare] = useState("");
  const [capacity, setCapacity] = useState("");
  const [bodyType, setBodyType] = useState("00");
  const [wheelType, setWheelType] = useState("");
  const [uf, setUf] = useState("");
  const [ownership, setOwnership] = useState<Vehicle["ownership"]>("proprio");
  const [ownerPartyId, setOwnerPartyId] = useState("");
  const [ownerRntrc, setOwnerRntrc] = useState("");
  const [ownerType, setOwnerType] = useState<Exclude<Vehicle["ownerType"], null> | "">("");
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [savedPlate, setSavedPlate] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const normalized = plate.toUpperCase().replace(/[\s-]/gu, "");
    const next: Errors = {};
    if (!NATIONAL_PLATE.test(normalized)) next.plate = "Use a placa no formato nacional (AAA9A99 ou AAA9999).";
    if (!/^\d{1,6}$/u.test(tare.trim())) next.tare = "Informe a tara em kg (só números, até 999999).";
    if (capacity.trim() !== "" && !/^\d{1,6}$/u.test(capacity.trim())) next.capacity = "Informe a capacidade em kg (só números, até 999999).";
    if (kind === "reboque" && capacity.trim() === "") next.capacity = "O reboque precisa da capacidade em kg.";
    if (kind === "tracao" && !wheelType) next.wheel = "Escolha o tipo de rodado do veículo de tração.";
    if (ownership === "terceiro") {
      if (!ownerPartyId) next.owner = "Escolha o proprietário do veículo.";
      if (!/^\d{8}$/u.test(ownerRntrc.trim())) next.rntrc = "O RNTRC do proprietário tem 8 dígitos.";
      if (!ownerType) next.ownerType = "Escolha o tipo do proprietário.";
    }
    setErrors(next);
    setSavedPlate(null);
    if (Object.keys(next).length > 0) return;
    const body = {
      establishmentId,
      kind,
      plate: normalized,
      ...(renavam.trim() ? { renavam: renavam.trim() } : {}),
      tareKg: Number(tare),
      ...(capacity.trim() ? { capacityKg: Number(capacity) } : {}),
      bodyType,
      ...(kind === "tracao" ? { wheelType } : {}),
      ...(uf ? { uf } : {}),
      ownership,
      ...(ownership === "terceiro" ? { ownerPartyId, ownerRntrc: ownerRntrc.trim(), ownerType: ownerType === "" ? null : ownerType } : {}),
    };
    busyRef.current = true;
    setProblem(null);
    try {
      await save.mutateAsync({ body: { ...body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) } });
      keeper.reset();
      setSavedPlate(normalized);
      setPlate("");
      setRenavam("");
      setTare("");
      setCapacity("");
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  const error = (key: keyof Errors) => (errors[key] ? <p className={FIELD_ERROR}>{errors[key]}</p> : null);

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Cadastrar veículo" className="space-y-3 border-t border-border pt-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Tipo de veículo">
          <NativeSelect value={kind} onChange={(event) => setKind(event.target.value as Vehicle["kind"])}>
            <option value="tracao">Tração (cavalo ou caminhão)</option>
            <option value="reboque">Reboque</option>
          </NativeSelect>
        </Field>
        <div className="space-y-1">
          <Field label="Placa"><Input value={plate} maxLength={10} autoComplete="off" onChange={(event) => setPlate(event.target.value)} aria-invalid={errors.plate ? true : undefined} /></Field>
          {error("plate")}
        </div>
        <Field label="Renavam (opcional)"><Input inputMode="numeric" value={renavam} maxLength={11} onChange={(event) => setRenavam(event.target.value)} /></Field>
        <div className="space-y-1">
          <Field label="Tara (kg)"><Input inputMode="numeric" value={tare} maxLength={6} onChange={(event) => setTare(event.target.value)} aria-invalid={errors.tare ? true : undefined} /></Field>
          {error("tare")}
        </div>
        <div className="space-y-1">
          <Field label="Capacidade (kg)"><Input inputMode="numeric" value={capacity} maxLength={6} onChange={(event) => setCapacity(event.target.value)} aria-invalid={errors.capacity ? true : undefined} /></Field>
          {error("capacity")}
        </div>
        <Field label="Carroceria">
          <NativeSelect value={bodyType} onChange={(event) => setBodyType(event.target.value)}>
            {BODY_TYPES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </NativeSelect>
        </Field>
        {kind === "tracao" ? (
          <div className="space-y-1">
            <Field label="Tipo de rodado">
              <NativeSelect value={wheelType} onChange={(event) => setWheelType(event.target.value)} aria-invalid={errors.wheel ? true : undefined}>
                <option value="">Escolha o rodado</option>
                {WHEEL_TYPES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
              </NativeSelect>
            </Field>
            {error("wheel")}
          </div>
        ) : null}
        <Field label="UF de licenciamento">
          <NativeSelect value={uf} onChange={(event) => setUf(event.target.value)}>
            <option value="">UF</option>
            {UFS.map((item) => <option key={item} value={item}>{item}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Propriedade">
          <NativeSelect value={ownership} onChange={(event) => setOwnership(event.target.value as Vehicle["ownership"])}>
            <option value="proprio">Próprio</option>
            <option value="terceiro">De terceiro</option>
          </NativeSelect>
        </Field>
        {ownership === "terceiro" ? (
          <>
            <div className="space-y-1">
              <Field label="Proprietário (pessoa do cadastro)">
                <NativeSelect value={ownerPartyId} onChange={(event) => setOwnerPartyId(event.target.value)} aria-invalid={errors.owner ? true : undefined}>
                  <option value="">Escolha a pessoa</option>
                  {(parties.data ?? []).map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                </NativeSelect>
              </Field>
              {error("owner")}
            </div>
            <div className="space-y-1">
              <Field label="RNTRC do proprietário"><Input inputMode="numeric" value={ownerRntrc} maxLength={8} onChange={(event) => setOwnerRntrc(event.target.value)} aria-invalid={errors.rntrc ? true : undefined} /></Field>
              {error("rntrc")}
            </div>
            <div className="space-y-1">
              <Field label="Tipo do proprietário">
                <NativeSelect value={ownerType} onChange={(event) => setOwnerType(event.target.value as typeof ownerType)} aria-invalid={errors.ownerType ? true : undefined}>
                  <option value="">Escolha o tipo</option>
                  {OWNER_TYPES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
                </NativeSelect>
              </Field>
              {error("ownerType")}
            </div>
          </>
        ) : null}
      </div>
      {problem ? <TransportProblemAlert info={problem} /> : null}
      {savedPlate ? <SuccessNote>Veículo {savedPlate} cadastrado.</SuccessNote> : null}
      <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
        {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Cadastrar veículo
      </Button>
    </form>
  );
}
