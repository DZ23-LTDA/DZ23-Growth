import { useEffect, useState } from "react";
import { Loader2, ReceiptText } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { buildFocusServicePayload } from "@/services/fiscal.service";
import { useIssueFiscalDocument } from "@/services/hooks/useFiscal";
import type { CompanySettingsDto } from "@/services/company-settings.service";
import type { Client } from "@/types/sofia";

type Props = { ready: boolean; providerName: string; company?: CompanySettingsDto; clients: Client[] };

const initial = {
  reference: "", municipalRegistration: "", providerMunicipalityCode: "", simpleNational: "true", specialTaxRegime: "6",
  customerId: "", customerName: "", customerDocument: "", customerEmail: "", customerPhone: "", street: "", number: "", complement: "", district: "", city: "", customerMunicipalityCode: "", state: "", postalCode: "",
  description: "", amount: "", taxRate: "", serviceListItem: "", municipalTaxCode: "", cnae: "", issWithheld: "false",
};

export function NfseIssueCard({ ready, providerName, company, clients }: Props) {
  const [form, setForm] = useState(() => providerDefaults(company));
  const [issues, setIssues] = useState<string[]>([]);
  const issue = useIssueFiscalDocument();
  const set = (name: keyof typeof initial, value: string) => setForm((current) => ({ ...current, [name]: value }));
  useEffect(() => {
    const defaults = providerDefaults(company);
    setForm((current) => ({
      ...current,
      municipalRegistration: current.municipalRegistration || defaults.municipalRegistration,
      providerMunicipalityCode: current.providerMunicipalityCode || defaults.providerMunicipalityCode,
      cnae: current.cnae || defaults.cnae,
    }));
  }, [company]);
  const selectCustomer = (id: string) => {
    const customer = clients.find((item) => item.id === id);
    setForm((current) => ({ ...current, customerId: id, customerName: customer?.name ?? "", customerDocument: customer?.document ?? "", customerEmail: customer?.email ?? "", customerPhone: customer?.phone ?? "" }));
  };
  const submit = async () => {
    const built = buildFocusServicePayload({
      issuedAt: new Date().toISOString(), simpleNational: form.simpleNational === "true", specialTaxRegime: form.specialTaxRegime as "1" | "2" | "3" | "4" | "5" | "6",
      provider: { cnpj: company?.cnpj ?? "", municipalRegistration: form.municipalRegistration, municipalityCode: form.providerMunicipalityCode },
      customer: { name: form.customerName, document: form.customerDocument, email: form.customerEmail, phone: form.customerPhone, street: form.street, number: form.number, complement: form.complement, district: form.district, city: form.city, municipalityCode: form.customerMunicipalityCode, state: form.state, postalCode: form.postalCode },
      service: { description: form.description, amount: Number(form.amount), taxRate: Number(form.taxRate), serviceListItem: form.serviceListItem, municipalTaxCode: form.municipalTaxCode, cnae: form.cnae, issWithheld: form.issWithheld === "true" },
    });
    const reference = form.reference.trim().replace(/[^A-Za-z0-9]/gu, "").slice(0, 64);
    const validation = built.ok ? (!reference ? ["Informe uma referência única para esta NFS-e."] : []) : built.issues.map((item) => item.message);
    setIssues(validation);
    if (!built.ok || validation.length) return;
    try { await issue.mutateAsync({ type: "nfse", reference, payload: built.payload }); toast.success(`NFS-e recebida por ${providerName} para processamento.`); setForm(providerDefaults(company)); }
    catch (error) { toast.error(error instanceof Error ? error.message : `${providerName} não aceitou a NFS-e.`); }
  };
  return <Card className="rounded-2xl">
    <CardHeader><CardTitle className="text-base">Emitir NFS-e de serviço</CardTitle><CardDescription>Prestador, tomador e serviço são validados antes do envio. Regras específicas do município continuam obrigatórias.</CardDescription></CardHeader>
    <CardContent className="space-y-5">
      {issues.length > 0 && <Alert variant="destructive"><AlertTitle>Dados municipais incompletos</AlertTitle><AlertDescription><ul className="list-disc pl-5">{issues.map((item) => <li key={item}>{item}</li>)}</ul></AlertDescription></Alert>}
      <FieldGrid>
        <Field label="Referência única"><Input value={form.reference} maxLength={64} placeholder="OS20260726001" onChange={(event) => set("reference", event.target.value)} /></Field>
        <Field label="CNPJ do prestador"><Input value={company?.cnpj ?? ""} readOnly title="Vem do cadastro da empresa" /></Field>
        <Field label="Inscrição municipal"><Input value={form.municipalRegistration} onChange={(event) => set("municipalRegistration", event.target.value)} /></Field>
        <Field label="Código IBGE do prestador"><Input value={form.providerMunicipalityCode} inputMode="numeric" maxLength={7} onChange={(event) => set("providerMunicipalityCode", event.target.value)} /></Field>
        <Field label="Simples Nacional"><Select value={form.simpleNational} onValueChange={(value) => set("simpleNational", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="true">Sim</SelectItem><SelectItem value="false">Não</SelectItem></SelectContent></Select></Field>
        <Field label="Regime especial"><Select value={form.specialTaxRegime} onValueChange={(value) => set("specialTaxRegime", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{[["1","Microempresa municipal"],["2","Estimativa"],["3","Sociedade de profissionais"],["4","Cooperativa"],["5","MEI"],["6","ME/EPP Simples"]].map(([value,label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent></Select></Field>
      </FieldGrid>
      <div><Label>Tomador cadastrado (opcional para preencher dados básicos)</Label><Select value={form.customerId} onValueChange={selectCustomer}><SelectTrigger><SelectValue placeholder="Selecionar cliente" /></SelectTrigger><SelectContent>{clients.map((client) => <SelectItem key={client.id} value={client.id}>{client.name}</SelectItem>)}</SelectContent></Select></div>
      <FieldGrid>
        <Field label="Nome/Razão social"><Input value={form.customerName} onChange={(event) => set("customerName", event.target.value)} /></Field>
        <Field label="CPF/CNPJ"><Input value={form.customerDocument} onChange={(event) => set("customerDocument", event.target.value)} /></Field>
        <Field label="E-mail"><Input type="email" value={form.customerEmail} onChange={(event) => set("customerEmail", event.target.value)} /></Field>
        <Field label="Telefone"><Input value={form.customerPhone} onChange={(event) => set("customerPhone", event.target.value)} /></Field>
        <Field label="Logradouro"><Input value={form.street} onChange={(event) => set("street", event.target.value)} /></Field>
        <Field label="Número"><Input value={form.number} onChange={(event) => set("number", event.target.value)} /></Field>
        <Field label="Complemento"><Input value={form.complement} onChange={(event) => set("complement", event.target.value)} /></Field>
        <Field label="Bairro"><Input value={form.district} onChange={(event) => set("district", event.target.value)} /></Field>
        <Field label="Município"><Input value={form.city} onChange={(event) => set("city", event.target.value)} /></Field>
        <Field label="Código IBGE do tomador"><Input value={form.customerMunicipalityCode} inputMode="numeric" maxLength={7} onChange={(event) => set("customerMunicipalityCode", event.target.value)} /></Field>
        <Field label="UF"><Input value={form.state} maxLength={2} onChange={(event) => set("state", event.target.value.toUpperCase())} /></Field>
        <Field label="CEP"><Input value={form.postalCode} onChange={(event) => set("postalCode", event.target.value)} /></Field>
      </FieldGrid>
      <Field label="Discriminação do serviço"><Textarea value={form.description} maxLength={4000} onChange={(event) => set("description", event.target.value)} /></Field>
      <FieldGrid>
        <Field label="Valor do serviço"><Input type="number" min="0.01" step="0.01" value={form.amount} onChange={(event) => set("amount", event.target.value)} /></Field>
        <Field label="Alíquota ISS (%)"><Input type="number" min="0" max="100" step="0.01" value={form.taxRate} onChange={(event) => set("taxRate", event.target.value)} /></Field>
        <Field label="Item lista de serviço"><Input value={form.serviceListItem} placeholder="17.01" onChange={(event) => set("serviceListItem", event.target.value)} /></Field>
        <Field label="Código tributário municipal"><Input value={form.municipalTaxCode} onChange={(event) => set("municipalTaxCode", event.target.value)} /></Field>
        <Field label="CNAE (quando exigido)"><Input value={form.cnae} onChange={(event) => set("cnae", event.target.value)} /></Field>
        <Field label="ISS retido"><Select value={form.issWithheld} onValueChange={(value) => set("issWithheld", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="false">Não</SelectItem><SelectItem value="true">Sim</SelectItem></SelectContent></Select></Field>
      </FieldGrid>
      <Button disabled={!ready || issue.isPending} onClick={() => void submit()}>{issue.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ReceiptText className="mr-2 h-4 w-4" />}Enviar NFS-e para {providerName}</Button>
      {!ready && <p className="text-xs text-muted-foreground">Conecte e valide {providerName} antes de emitir.</p>}
    </CardContent>
  </Card>;
}

function FieldGrid({ children }: { children: React.ReactNode }) { return <div className="grid gap-3 md:grid-cols-2">{children}</div>; }
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <div className="space-y-1.5"><Label>{label}</Label>{children}</div>; }
function providerDefaults(company?: CompanySettingsDto) { return { ...initial, municipalRegistration: company?.municipalRegistration ?? "", providerMunicipalityCode: company?.municipalityCode ?? "", cnae: company?.cnae?.replace(/\D/gu, "") ?? "" }; }
