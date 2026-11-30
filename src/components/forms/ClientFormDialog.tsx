import { useEffect, useRef, useState } from "react";
import { rejeitarCampo, limparInvalido } from "@/lib/focus-invalid-field";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCreateContact, useUpdateContact } from "@/services/hooks/useContacts";
import { CnpjLookupField } from "@/components/forms/CnpjLookupField";
import { sanitizeCnpj } from "@/services/public-apis/cnpj.service";
import type { Client, ClientStatus } from "@/types/sofia";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client?: Client | null;
  prefill?: Partial<typeof empty> | null;
}

const empty = {
  name: "",
  phone: "",
  email: "",
  company: "",
  document: "",
  city: "",
  status: "Lead" as ClientStatus,
  tags: "",
  notes: "",
  marketingConsent: false,
};

export function ClientFormDialog({ open, onOpenChange, client, prefill }: Props) {
  const createContact = useCreateContact();
  const updateContact = useUpdateContact();
  const [form, setForm] = useState(empty);
  const [skillFields, setSkillFields] = useState<Record<string, string>>({});

  useEffect(() => {
    if (client) {
      setForm({
        name: client.name,
        phone: client.phone ?? "",
        email: client.email ?? "",
        company: client.company ?? "",
        document: client.document ?? "",
        city: client.city ?? "",
        status: client.status,
        tags: client.tags.join(", "),
        notes: client.notes ?? "",
        marketingConsent: client.marketingConsent === true && client.marketingOptOut !== true,
      });
      setSkillFields(client.skillFields ?? {});
    } else {
      setForm({ ...empty, ...(prefill ?? {}) });
      setSkillFields({});
    }
  }, [client, open, prefill]);

  const nomeRef = useRef<HTMLInputElement>(null);
  const telefoneRef = useRef<HTMLInputElement>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim()) {
      rejeitarCampo(nomeRef.current, "Nome é obrigatório");
      return;
    }
    if (!form.phone.trim() && !form.email.trim()) {
      rejeitarCampo(telefoneRef.current, "Informe telefone ou e-mail");
      return;
    }
    const cleanSkill = Object.fromEntries(
      Object.entries(skillFields).filter(([, v]) => v && v.trim() !== ""),
    );
    const data = {
      name: form.name.trim(),
      phone: form.phone.trim() || undefined,
      email: form.email.trim() || undefined,
      company: form.company.trim() || undefined,
      document: form.document.trim() || undefined,
      city: form.city.trim() || undefined,
      status: form.status,
      tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
      notes: form.notes.trim() || undefined,
      marketingConsent: form.marketingConsent,
      marketingConsentAt: form.marketingConsent ? (client?.marketingConsentAt ?? new Date().toISOString()) : undefined,
      marketingOptOut: !form.marketingConsent,
      marketingOptOutAt: !form.marketingConsent && client?.marketingConsent ? new Date().toISOString() : client?.marketingOptOutAt,
      skillFields: Object.keys(cleanSkill).length ? cleanSkill : undefined,
    };
    if (client) {
      updateContact.mutate(
        { id: client.id, patch: data },
        {
          onSuccess: () => {
            toast.success("Cliente atualizado");
            onOpenChange(false);
          },
          onError: () => toast.error("Nao foi possivel atualizar o cliente"),
        },
      );
      return;
    }
    createContact.mutate(data, {
      onSuccess: () => {
        toast.success("Cliente cadastrado com sucesso");
        onOpenChange(false);
      },
      onError: () => toast.error("Nao foi possivel cadastrar o cliente"),
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{client ? "Editar cliente" : "Novo cliente"}</DialogTitle>
          <DialogDescription>Preencha os dados do cliente. Nome e contato são obrigatórios.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          <Field label="Nome *" className="sm:col-span-2">
            <Input
              ref={nomeRef}
              value={form.name}
              onChange={(e) => { limparInvalido(nomeRef.current); setForm({ ...form, name: e.target.value }); }}
            />
          </Field>
          <Field label="Telefone">
            <Input
              ref={telefoneRef}
              value={form.phone}
              onChange={(e) => { limparInvalido(telefoneRef.current); setForm({ ...form, phone: e.target.value }); }}
              placeholder="+55 11 ..."
            />
          </Field>
          <Field label="E-mail">
            <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
          <Field label="Empresa">
            <Input value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
          </Field>
          <Field label="CPF/CNPJ">
            <CnpjLookupField
              value={form.document}
              onChange={(v) => setForm((s) => ({ ...s, document: v }))}
              onResolved={(d) =>
                {
                  setForm((s) => ({
                    ...s,
                    document: sanitizeCnpj(s.document) || d.cnpj,
                    company: s.company || d.nomeFantasia || d.razaoSocial,
                    city: s.city || [d.municipio, d.uf].filter(Boolean).join("/"),
                    email: s.email || d.email || "",
                    phone: s.phone || d.telefone || "",
                  }));
                  setSkillFields((current) => ({
                    ...current,
                    logradouro: current.logradouro || d.logradouro || "",
                    numero: current.numero || d.numero || "",
                    complemento: current.complemento || d.complemento || "",
                    bairro: current.bairro || d.bairro || "",
                    cidade: current.cidade || d.municipio || "",
                    codigoMunicipio: current.codigoMunicipio || d.codigoMunicipioIbge || "",
                    uf: current.uf || d.uf || "",
                    cep: current.cep || d.cep || "",
                  }));
                }
              }
            />
          </Field>
          <Field label="Cidade">
            <Input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} />
          </Field>
          <Field label="Status">
            <Select value={form.status} onValueChange={(v) => setForm({ ...form, status: v as ClientStatus })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="Lead">Lead</SelectItem>
                <SelectItem value="Ativo">Ativo</SelectItem>
                <SelectItem value="Inativo">Inativo</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Tags (separadas por vírgula)" className="sm:col-span-2">
            <Input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="vip, whatsapp, indicacao" />
          </Field>
          <Field label="Observações" className="sm:col-span-2">
            <Textarea rows={3} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </Field>
          <fieldset className="grid gap-3 rounded-md border p-3 sm:col-span-2 sm:grid-cols-2">
            <legend className="px-1 text-xs font-semibold">Endereço fiscal</legend>
            <Field label="Logradouro"><Input value={skillFields.logradouro ?? ""} onChange={(e) => setSkillFields({ ...skillFields, logradouro: e.target.value })} /></Field>
            <Field label="Número"><Input value={skillFields.numero ?? ""} onChange={(e) => setSkillFields({ ...skillFields, numero: e.target.value })} /></Field>
            <Field label="Complemento"><Input value={skillFields.complemento ?? ""} onChange={(e) => setSkillFields({ ...skillFields, complemento: e.target.value })} /></Field>
            <Field label="Bairro"><Input value={skillFields.bairro ?? ""} onChange={(e) => setSkillFields({ ...skillFields, bairro: e.target.value })} /></Field>
            {/*
              Named for the block it belongs to. There is another "Cidade" in the
              main section of this same dialog, and two identically labelled
              empty fields gave no way to tell which one to fill.
            */}
            <Field label="Cidade do endereço fiscal"><Input value={skillFields.cidade ?? ""} onChange={(e) => setSkillFields({ ...skillFields, cidade: e.target.value })} /></Field>
            {/*
              Nobody knows their customer's IBGE municipality code by heart, so
              asking for it as a bare seven-digit box got it left blank or
              invented. It is derived from the CEP, and it is only needed for
              fiscal documents.
            */}
            <Field label="Código IBGE do município">
              <Input inputMode="numeric" value={skillFields.codigoMunicipio ?? ""} onChange={(e) => setSkillFields({ ...skillFields, codigoMunicipio: e.target.value })} />
              <span className="mt-1 block text-xs text-muted-foreground">
                Opcional. Preenchido pelo CEP e usado apenas na emissão fiscal.
              </span>
            </Field>
            <Field label="UF"><Input maxLength={2} value={skillFields.uf ?? ""} onChange={(e) => setSkillFields({ ...skillFields, uf: e.target.value.toUpperCase() })} /></Field>
            <Field label="CEP"><Input inputMode="numeric" value={skillFields.cep ?? ""} onChange={(e) => setSkillFields({ ...skillFields, cep: e.target.value })} /></Field>
          </fieldset>
          <div className="flex items-start gap-2 rounded-md border p-3 sm:col-span-2">
            <Checkbox
              id="marketing-consent"
              checked={form.marketingConsent}
              onCheckedChange={(checked) => setForm({ ...form, marketingConsent: checked === true })}
            />
            <div className="space-y-1">
              <Label htmlFor="marketing-consent" className="text-sm">Autorizou mensagens promocionais</Label>
              <p className="text-xs text-muted-foreground">Marque somente quando houver consentimento comprovável. Ao desmarcar, o contato é excluído de novas campanhas.</p>
            </div>
          </div>
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="submit">{client ? "Salvar alterações" : "Cadastrar cliente"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`space-y-1.5 ${className ?? ""}`}>
      <Label className="text-xs">{label}</Label>
      {children}
    </div>
  );
}
