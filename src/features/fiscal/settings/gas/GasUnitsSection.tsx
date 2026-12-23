import { Loader2, Plus } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RestrictedField, RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { FiscalCodeField } from "@/features/catalog/FiscalCodeField";
import { NativeSelect } from "@/features/catalog/fields";
import type { ContractSummary } from "@/features/sales/api";
import { useContracts, usePartyNames } from "@/features/sales/hooks";

import { normalizeFiscalCode } from "../../../../../backend/shared/src/fiscal-codes";

import { GAS_CONSUMPTION_CLASSES, GAS_EQUIPMENT, GAS_INSTALLATION_TYPES, GAS_METER_TYPES, type GasUnit } from "../../gas/api";
import { useGasProductOptions, useGasUnits, useSaveGasUnit } from "../../gas/hooks";
import { cadastroErrorInfo, type CadastroErrorInfo } from "../../telecom/api";
import { TransportProblemAlert } from "../../transport/shared";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "../shared";
import { FIELD_ERROR } from "../text";

const PRODUCTS_PATH = "/dashboard/produtos";

type Errors = Partial<Record<"contract" | "product" | "code" | "city" | "cClass" | "serial" | "meterType" | "classDescription", string>>;

const meterText = (unit: GasUnit) => (unit.meter.equipmentType === "1"
  ? `Medidor${unit.meter.meterType ? ` · ${GAS_METER_TYPES.find(([code]) => code === unit.meter.meterType)?.[1] ?? unit.meter.meterType}` : ""}`
  : "Conversor");

/**
 * F4-M8b — unidade consumidora de gás de cada contrato: instalação (código, tipo, classe de consumo, município), o cClass do item e o
 * medidor (equipamento, tipo do medidor, número de série). Regras do leiaute (MOC NFGas 1.00g Anexo I): medidor exige o tipo (rej. 520),
 * conversor não tem tipo (rej. 521), classe 99 pede a descrição (rej. 522). O servidor confere de novo e a versão; o 409 recarrega.
 */
export function GasUnitsSection() {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const units = useGasUnits();
  const canContracts = can("contracts");
  const contracts = useContracts({}, { enabled: canContracts });
  const items = contracts.data ?? [];
  const names = usePartyNames(can("customers") || can("suppliers") ? items.map((contract) => contract.partyId) : []);
  const [editing, setEditing] = useState<{ unit: GasUnit | null } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<CadastroErrorInfo | null>(null);
  const contractName = (id: string) => {
    const contract = items.find((item) => item.id === id);
    return contract ? `Contrato nº ${contract.number}${names.get(contract.partyId) ? ` · ${names.get(contract.partyId)}` : ""}` : "Contrato";
  };

  return (
    <SettingsSection id="unidades-gas" title="NFGás — unidades consumidoras e medidores" description="Onde o gás é entregue e qual medidor o mede: uma unidade por contrato. As leituras mensais são lançadas em Notas fiscais › Gás.">
      {units.isPending ? <SectionLoading title="Carregando as unidades…" /> : null}
      {units.isError ? <SectionProblem error={units.error} onRetry={() => void units.refetch()} /> : null}
      {units.isSuccess ? (
        <>
          {(units.data ?? []).length === 0 ? (
            <div className="space-y-1 text-sm">
              <p className="font-medium">Nenhuma unidade consumidora cadastrada</p>
              <p className="text-muted-foreground">A NFGás do ciclo precisa da unidade e do medidor do contrato. Cadastre abaixo.</p>
            </div>
          ) : (
            <ul aria-label="Unidades consumidoras" className="divide-y divide-border rounded-md border border-border">
              {(units.data ?? []).map((unit) => (
                <li key={unit.id} aria-label={`Unidade ${unit.unitCode}`} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <div className="min-w-0">
                    <p className="break-words font-medium">Unidade {unit.unitCode} · {contractName(unit.contractId)}</p>
                    <p className="text-muted-foreground">{meterText(unit)} · {unit.meter.serial}</p>
                  </div>
                  {canEdit ? (
                    <Button type="button" size="sm" variant="outline" aria-label={`Editar a unidade ${unit.unitCode}`} onClick={() => { setSaved(null); setProblem(null); setEditing({ unit }); }}>
                      Editar unidade
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {problem ? <TransportProblemAlert info={problem}>{problem.versionConflict ? <p className="text-foreground">Lemos o cadastro de novo. Abra a unidade outra vez, confira e repita a alteração.</p> : null}</TransportProblemAlert> : null}
          {saved ? <SuccessNote>{saved}</SuccessNote> : null}
          {canContracts ? null : <RestrictedNote what="você não vê os contratos, então as unidades aparecem sem o contrato e não dá para cadastrar uma nova" />}
          {canEdit ? (
            // FIX-O9 (15): os contratos são a base do cadastro — carregando, o formulário espera; falhou, o aviso traz Tentar de novo.
            editing && canContracts && contracts.isPending ? <SectionLoading title="Carregando os contratos…" />
            : editing && contracts.isError ? <SectionProblem error={contracts.error} onRetry={() => void contracts.refetch()} />
            : editing ? (
              <UnitForm
                key={`${editing.unit?.id ?? "nova"}:${editing.unit?.rowVersion ?? 0}`}
                unit={editing.unit}
                contracts={items}
                canContracts={canContracts}
                taken={new Set((units.data ?? []).map((item) => item.contractId))}
                contractName={contractName}
                onCancel={() => setEditing(null)}
                onSaved={(message) => { setEditing(null); setSaved(message); setProblem(null); }}
                onProblem={(info) => { setEditing(null); setSaved(null); setProblem(info); }}
              />
            ) : !canContracts ? null : <Button type="button" onClick={() => { setSaved(null); setProblem(null); setEditing({ unit: null }); }}><Plus aria-hidden="true" />Cadastrar unidade</Button>
          ) : <ReadOnlyNote>Só quem pode editar as configurações fiscais cadastra a unidade consumidora.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

interface FormProps {
  unit: GasUnit | null;
  contracts: ContractSummary[];
  canContracts: boolean;
  taken: ReadonlySet<string>;
  contractName: (id: string) => string;
  onCancel: () => void;
  onSaved: (message: string) => void;
  onProblem: (info: CadastroErrorInfo) => void;
}

function UnitForm({ unit, contracts, canContracts, taken, contractName, onCancel, onSaved, onProblem }: FormProps) {
  const save = useSaveGasUnit();
  const { can } = useAccess();
  const canProducts = can("products");
  const { products, options: productOptions } = useGasProductOptions(unit?.productId ?? null);
  const noProducts = products.isSuccess && productOptions.length === 0;
  const busyRef = useRef(false);
  const [contractId, setContractId] = useState(unit?.contractId ?? "");
  const [productId, setProductId] = useState(unit?.productId ?? "");
  const [code, setCode] = useState(unit?.unitCode ?? "");
  const [installation, setInstallation] = useState<string>(unit?.installationType ?? "1");
  const [consumption, setConsumption] = useState<string>(unit?.consumptionClass ?? "01");
  const [classDescription, setClassDescription] = useState(unit?.classDescription ?? "");
  const [city, setCity] = useState(unit?.serviceAddressCityIbge ?? "");
  const [cClass, setCClass] = useState(unit?.cClass ?? "");
  const [equipment, setEquipment] = useState<string>(unit?.meter.equipmentType ?? "1");
  const [meterType, setMeterType] = useState<string>(unit?.meter.meterType ?? "");
  const [serial, setSerial] = useState(unit?.meter.serial ?? "");
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<CadastroErrorInfo | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const next: Errors = {};
    const ibge = normalizeFiscalCode("ibge_municipio", city.trim());
    if (!contractId) next.contract = "Escolha o contrato.";
    if (!productId) next.product = "Escolha o produto (gás) que a unidade fatura.";
    if (code.trim() === "" || code.trim().length > 15) next.code = "O código da unidade tem de 1 a 15 caracteres.";
    if (ibge === null) next.city = "Informe o município da instalação (código IBGE de 7 dígitos).";
    if (!/^\d{7}$/u.test(cClass.trim())) next.cClass = "O cClass tem 7 dígitos.";
    if (serial.trim().length < 2 || serial.trim().length > 20) next.serial = "O número de série do medidor tem de 2 a 20 caracteres.";
    if (equipment === "1" && meterType === "") next.meterType = "Escolha o tipo do medidor.";
    if (consumption === "99" && classDescription.trim() === "") next.classDescription = "Descreva a classe de consumo.";
    setErrors(next);
    if (Object.keys(next).length > 0 || ibge === null) return;
    setProblem(null);
    busyRef.current = true;
    try {
      await save.mutateAsync({
        contractId,
        body: {
          productId,
          unitCode: code.trim(),
          installationType: installation as GasUnit["installationType"],
          consumptionClass: consumption as GasUnit["consumptionClass"],
          classDescription: consumption === "99" ? classDescription.trim() : null,
          serviceAddressCityIbge: ibge,
          cClass: cClass.trim(),
          meter: { equipmentType: equipment as GasUnit["meter"]["equipmentType"], meterType: equipment === "1" ? (meterType as GasUnit["meter"]["meterType"]) : null, serial: serial.trim() },
          ...(unit ? { expectedRowVersion: unit.rowVersion } : {}),
        },
      });
      onSaved(`Unidade salva: ${code.trim()}.`);
    } catch (failure) {
      const info = cadastroErrorInfo(failure);
      if (info.versionConflict) onProblem(info);
      else setProblem(info);
    } finally {
      busyRef.current = false;
    }
  };

  const available = contracts.filter((contract) => contract.id === unit?.contractId || !taken.has(contract.id));
  const error = (key: keyof Errors) => (errors[key] ? <p className={FIELD_ERROR}>{errors[key]}</p> : null);

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Unidade consumidora de gás" className="space-y-3 border-t border-border pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          {canContracts ? <Field label="Contrato da unidade">
            <NativeSelect value={contractId} disabled={unit !== null} onChange={(event) => setContractId(event.target.value)} aria-invalid={errors.contract ? true : undefined}>
              <option value="">Escolha o contrato</option>
              {available.map((contract) => <option key={contract.id} value={contract.id}>{contractName(contract.id)}</option>)}
            </NativeSelect>
          </Field> : <RestrictedField label="Contrato da unidade" what="você não vê os contratos; o contrato já gravado continua" />}
          {error("contract")}
        </div>
        <div className="space-y-1">
          {!canProducts ? (
            <RestrictedField label="Produto do gás (mercadoria)" what={unit?.productId ? "você não vê os produtos; o produto já gravado continua" : "você não vê os produtos, e a unidade precisa de um"} />
          ) : noProducts ? (
            // FIX-O15 (8b): sem produto cadastrado o seletor vazio não diz o que fazer.
            <div className="space-y-1 rounded-md border border-border p-3 text-sm">
              <p className="font-medium">Nenhum produto cadastrado para o gás</p>
              <p className="text-muted-foreground">A NFGás fatura o gás como mercadoria. Cadastre o produto do gás em Produtos, com o NCM e a origem da mercadoria, e volte aqui para escolher.</p>
              <Link to={PRODUCTS_PATH} className="font-medium text-primary underline underline-offset-4">Ir para Produtos</Link>
            </div>
          ) : (
            <>
              <Field label="Produto do gás (mercadoria)">
                <NativeSelect value={productId} disabled={!products.isSuccess} onChange={(event) => setProductId(event.target.value)} aria-invalid={errors.product ? true : undefined}>
                  <option value="">Escolha o produto</option>
                  {productOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </NativeSelect>
              </Field>
              {error("product")}
            </>
          )}
          {/* FIX-O9 (15): sem a lista de produtos o select fica vazio — o aviso traz Tentar de novo. */}
          {canProducts && products.isPending ? <p role="status" className="text-xs text-muted-foreground">Carregando os produtos…</p> : null}
          {products.isError ? <SectionProblem error={products.error} onRetry={() => void products.refetch()} /> : null}
        </div>
        <div className="space-y-1">
          <Field label="Código da unidade"><Input value={code} maxLength={15} autoComplete="off" onChange={(event) => setCode(event.target.value)} aria-invalid={errors.code ? true : undefined} /></Field>
          {error("code")}
        </div>
        <Field label="Tipo de instalação">
          <NativeSelect value={installation} onChange={(event) => setInstallation(event.target.value)}>
            {GAS_INSTALLATION_TYPES.map((item) => <option key={item} value={item}>{`Código ${item} (tabela D30 do MOC NFGas)`}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Classe de consumo">
          <NativeSelect value={consumption} onChange={(event) => setConsumption(event.target.value)}>
            {GAS_CONSUMPTION_CLASSES.map((item) => <option key={item} value={item}>{item === "99" ? "99 — outra classe (descrever)" : `Classe ${item} (tabela D31 do MOC NFGas)`}</option>)}
          </NativeSelect>
        </Field>
        {consumption === "99" ? (
          <div className="space-y-1">
            <Field label="Descrição da classe"><Input value={classDescription} maxLength={200} onChange={(event) => setClassDescription(event.target.value)} aria-invalid={errors.classDescription ? true : undefined} /></Field>
            {error("classDescription")}
          </div>
        ) : null}
        <FiscalCodeField type="ibge_municipio" label="Município da instalação (IBGE)" value={city} onChange={setCity} {...(errors.city ? { error: errors.city } : {})} />
        <div className="space-y-1">
          <Field label="Classificação do item (cClass)"><Input inputMode="numeric" value={cClass} maxLength={7} autoComplete="off" onChange={(event) => setCClass(event.target.value)} aria-invalid={errors.cClass ? true : undefined} /></Field>
          {error("cClass")}
          <p className="text-xs text-muted-foreground">7 dígitos. O DZ23 ainda não tem a tabela oficial do cClass da NFGás (pendência PEND-59): informe o código que o contador indicar.</p>
        </div>
        <Field label="Equipamento">
          <NativeSelect value={equipment} onChange={(event) => { setEquipment(event.target.value); if (event.target.value === "2") setMeterType(""); }}>
            {GAS_EQUIPMENT.map(([item, label]) => <option key={item} value={item}>{label}</option>)}
          </NativeSelect>
        </Field>
        {equipment === "1" ? (
          <div className="space-y-1">
            <Field label="Tipo do medidor">
              <NativeSelect value={meterType} onChange={(event) => setMeterType(event.target.value)} aria-invalid={errors.meterType ? true : undefined}>
                <option value="">Escolha o tipo</option>
                {GAS_METER_TYPES.map(([item, label]) => <option key={item} value={item}>{label}</option>)}
              </NativeSelect>
            </Field>
            {error("meterType")}
          </div>
        ) : null}
        <div className="space-y-1">
          <Field label="Número de série do medidor"><Input value={serial} maxLength={20} autoComplete="off" onChange={(event) => setSerial(event.target.value)} aria-invalid={errors.serial ? true : undefined} /></Field>
          {error("serial")}
        </div>
      </div>
      {problem ? <TransportProblemAlert info={problem} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending || (canProducts ? !products.isSuccess || noProducts : productId === "")} aria-busy={save.isPending}>
          {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Salvar unidade
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}
