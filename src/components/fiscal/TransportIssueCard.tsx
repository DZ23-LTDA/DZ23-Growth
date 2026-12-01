import { useEffect, useState } from "react";
import { Loader2, Truck } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Field as DsField } from "@/components/ds/Field";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { buildFocusTransportPayload } from "@/services/fiscal.service";
import { useIssueFiscalDocument } from "@/services/hooks/useFiscal";
import type { CompanySettingsDto } from "@/services/company-settings.service";

const initial = {
  type: "cte" as "cte" | "mdfe", reference: "", stateRegistration: "", issuerMunicipalityCode: "", issuerCity: "", issuerState: "",
  originCode: "", originCity: "", originState: "", destinationCode: "", destinationCity: "", destinationState: "",
  description: "", cargoValue: "", weightKg: "", documentKeys: "", cfop: "5353", serviceValue: "", amountReceivable: "", icmsCst: "00",
  plate: "", renavam: "", vehicleState: "", rntrc: "",
};

type Props = { ready: boolean; company?: CompanySettingsDto; companyName: string };

export function TransportIssueCard({ ready, company, companyName }: Props) {
  const [form, setForm] = useState(() => issuerDefaults(company));
  const [issues, setIssues] = useState<string[]>([]);
  const issue = useIssueFiscalDocument();
  const set = (name: keyof typeof initial, value: string) => setForm((current) => ({ ...current, [name]: value }));
  useEffect(() => {
    const defaults = issuerDefaults(company);
    setForm((current) => ({
      ...current,
      stateRegistration: current.stateRegistration || defaults.stateRegistration,
      issuerMunicipalityCode: current.issuerMunicipalityCode || defaults.issuerMunicipalityCode,
      issuerCity: current.issuerCity || defaults.issuerCity,
      issuerState: current.issuerState || defaults.issuerState,
      originCode: current.originCode || defaults.originCode,
      originCity: current.originCity || defaults.originCity,
      originState: current.originState || defaults.originState,
    }));
  }, [company]);
  const submit = async () => {
    const reference = form.reference.trim().replace(/[^A-Za-z0-9]/gu, "").slice(0, 64);
    const built = buildFocusTransportPayload({
      type: form.type, reference, company: { cnpj: company?.cnpj, name: companyName },
      issuer: { stateRegistration: form.stateRegistration, municipalityCode: form.issuerMunicipalityCode, city: form.issuerCity, state: form.issuerState },
      route: { originCode: form.originCode, originCity: form.originCity, originState: form.originState, destinationCode: form.destinationCode, destinationCity: form.destinationCity, destinationState: form.destinationState },
      cargo: { description: form.description, value: Number(form.cargoValue), weightKg: Number(form.weightKg), documentKeys: form.documentKeys.split(/\s+/u) },
      vehicle: { plate: form.plate, renavam: form.renavam, state: form.vehicleState, rntrc: form.rntrc },
      cte: { cfop: form.cfop, serviceValue: Number(form.serviceValue), amountReceivable: Number(form.amountReceivable), icmsCst: form.icmsCst },
    });
    const validation = [...(!reference ? ["Informe uma referência única para o documento."] : []), ...(built.ok ? [] : built.issues.map((item) => item.message))];
    setIssues(validation);
    if (!built.ok || validation.length) return;
    try {
      await issue.mutateAsync({ type: form.type, reference, payload: built.payload });
      toast.success(`${form.type.toUpperCase()} recebido pela Focus NFe para processamento.`);
      setForm(issuerDefaults(company));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `A Focus NFe não aceitou o ${form.type.toUpperCase()}.`);
    }
  };

  return <Card className="rounded-2xl">
    <CardHeader><CardTitle className="flex items-center gap-2 text-base"><Truck className="h-4 w-4" />CT-e e MDF-e rodoviário</CardTitle><CardDescription>Emissão guiada, sem JSON: rota, carga, documentos vinculados e veículo são validados antes do envio.</CardDescription></CardHeader>
    <CardContent className="space-y-5">
      {issues.length ? <Alert variant="destructive"><AlertTitle>Revise os dados de transporte</AlertTitle><AlertDescription><ul className="list-disc pl-5">{issues.map((item) => <li key={item}>{item}</li>)}</ul></AlertDescription></Alert> : null}
      <FieldGrid>
        <Field label="Documento"><Select value={form.type} onValueChange={(value) => set("type", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="cte">CT-e</SelectItem><SelectItem value="mdfe">MDF-e</SelectItem></SelectContent></Select></Field>
        <Field label="Referência única"><Input value={form.reference} maxLength={64} placeholder="VIAGEM20260726001" onChange={(event) => set("reference", event.target.value)} /></Field>
        <Field label="CNPJ emitente"><Input value={company?.cnpj ?? ""} readOnly /></Field>
        <Field label="Razão social"><Input value={companyName} readOnly /></Field>
        <Field label="Inscrição estadual"><Input value={form.stateRegistration} onChange={(event) => set("stateRegistration", event.target.value)} /></Field>
        <Field label="Código IBGE emitente"><Input inputMode="numeric" maxLength={7} value={form.issuerMunicipalityCode} onChange={(event) => set("issuerMunicipalityCode", event.target.value)} /></Field>
        <Field label="Município emitente"><Input value={form.issuerCity} onChange={(event) => set("issuerCity", event.target.value)} /></Field>
        <Field label="UF emitente"><UfInput value={form.issuerState} onChange={(value) => set("issuerState", value)} /></Field>
      </FieldGrid>
      <section className="space-y-3"><h3 className="font-medium">Rota</h3><FieldGrid>
        <Field label="Código IBGE origem"><Input inputMode="numeric" maxLength={7} value={form.originCode} onChange={(event) => set("originCode", event.target.value)} /></Field>
        <Field label="Município origem"><Input value={form.originCity} onChange={(event) => set("originCity", event.target.value)} /></Field>
        <Field label="UF origem"><UfInput value={form.originState} onChange={(value) => set("originState", value)} /></Field>
        <Field label="Código IBGE destino"><Input inputMode="numeric" maxLength={7} value={form.destinationCode} onChange={(event) => set("destinationCode", event.target.value)} /></Field>
        <Field label="Município destino"><Input value={form.destinationCity} onChange={(event) => set("destinationCity", event.target.value)} /></Field>
        <Field label="UF destino"><UfInput value={form.destinationState} onChange={(value) => set("destinationState", value)} /></Field>
      </FieldGrid></section>
      <section className="space-y-3"><h3 className="font-medium">Carga e documentos</h3><FieldGrid>
        <Field label="Produto predominante"><Input value={form.description} onChange={(event) => set("description", event.target.value)} /></Field>
        <Field label="Valor total da carga"><Input type="number" min="0.01" step="0.01" value={form.cargoValue} onChange={(event) => set("cargoValue", event.target.value)} /></Field>
        <Field label="Peso bruto (kg)"><Input type="number" min="0.0001" step="0.0001" value={form.weightKg} onChange={(event) => set("weightKg", event.target.value)} /></Field>
      </FieldGrid><Field label={form.type === "cte" ? "Chaves das NF-e (uma por linha)" : "Chaves dos CT-e (uma por linha)"}><Textarea value={form.documentKeys} placeholder="44 dígitos" onChange={(event) => set("documentKeys", event.target.value)} /></Field></section>
      {form.type === "cte" ? <section className="space-y-3"><h3 className="font-medium">Frete e tributação</h3><FieldGrid>
        <Field label="CFOP"><Input inputMode="numeric" maxLength={4} value={form.cfop} onChange={(event) => set("cfop", event.target.value)} /></Field>
        <Field label="Valor total do frete"><Input type="number" min="0.01" step="0.01" value={form.serviceValue} onChange={(event) => set("serviceValue", event.target.value)} /></Field>
        <Field label="Valor a receber"><Input type="number" min="0" step="0.01" value={form.amountReceivable} onChange={(event) => set("amountReceivable", event.target.value)} /></Field>
        <Field label="CST do ICMS"><Select value={form.icmsCst} onValueChange={(value) => set("icmsCst", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{["00","20","40","41","51","60","70","90","90_simples_nacional"].map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent></Select></Field>
      </FieldGrid></section> : <section className="space-y-3"><h3 className="font-medium">Veículo de tração</h3><FieldGrid>
        <Field label="Placa"><Input maxLength={8} value={form.plate} onChange={(event) => set("plate", event.target.value.toUpperCase())} /></Field>
        <Field label="RENAVAM"><Input inputMode="numeric" value={form.renavam} onChange={(event) => set("renavam", event.target.value)} /></Field>
        <Field label="UF do veículo"><UfInput value={form.vehicleState} onChange={(value) => set("vehicleState", value)} /></Field>
        <Field label="RNTRC"><Input inputMode="numeric" value={form.rntrc} onChange={(event) => set("rntrc", event.target.value)} /></Field>
      </FieldGrid></section>}
      <Button disabled={!ready || issue.isPending} onClick={() => void submit()}>{issue.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Truck className="mr-2 h-4 w-4" />}Enviar {form.type.toUpperCase()} para Focus NFe</Button>
    </CardContent>
  </Card>;
}

function FieldGrid({ children }: { children: React.ReactNode }) { return <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">{children}</div>; }
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <DsField label={label} className="min-w-0">{children}</DsField>; }
function UfInput({ value, onChange }: { value: string; onChange: (value: string) => void }) { return <Input value={value} maxLength={2} onChange={(event) => onChange(event.target.value.toUpperCase())} />; }
function issuerDefaults(company?: CompanySettingsDto) { return { ...initial, stateRegistration: company?.stateRegistration ?? "", issuerMunicipalityCode: company?.municipalityCode ?? "", issuerCity: company?.city ?? "", issuerState: company?.state ?? "", originCode: company?.municipalityCode ?? "", originCity: company?.city ?? "", originState: company?.state ?? "" }; }
