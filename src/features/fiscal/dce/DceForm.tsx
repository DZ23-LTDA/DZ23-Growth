import { Loader2, Plus, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/features/catalog/fields";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay } from "@/hooks/useBusinessDay";

import { useFiscalEstablishments } from "../hooks";
import type { TransportErrorInfo } from "../transport/api";
import { usePartyOptions } from "../transport/hooks";
import { centsToInput, digitsOnly } from "../transport/labels";
import { FIELD_ERROR_CLASS, TransportProblemAlert } from "../transport/shared";

import {
  DCE_EMITTER_ROLES, DCE_MODE_LABEL, DCE_ROLE_LABEL, DCE_TRANSPORT_MODES, dceErrorInfo, parseMoneyToCents, parseQuantity,
  type DceDeclarationInput, type DceDeclarationView, type DceEmitterRole, type DceTransportMode,
} from "./api";
import { useSaveDceDeclaration } from "./hooks";

interface ItemDraft {
  description: string;
  ncm: string;
  quantity: string;
  value: string;
}

const emptyItem = (): ItemDraft => ({ description: "", ncm: "", quantity: "", value: "" });

export interface DceFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Sem declaração = nova. */
  declaration: DceDeclarationView | null;
  onSaved: () => void;
}

/**
 * F4-M8b — cadastro da declaração de conteúdo. O navegador só organiza o que a pessoa digitou (valor em reais → centavos inteiros,
 * quantidade em texto decimal): as regras do leiaute (remetente contribuinte do ICMS, NCM, limites, papel de quem assina…) são do
 * servidor e voltam com a fonte. Declaração com DC-e emitida não é alterada: o servidor recusa (409) e a tela explica.
 */
export function DceForm({ open, onOpenChange, declaration, onSaved }: DceFormProps) {
  const save = useSaveDceDeclaration();
  const parties = usePartyOptions();
  const establishments = useFiscalEstablishments(true);
  const active = (establishments.data ?? []).filter((item) => item.active);
  const busyRef = useRef(false);
  const [establishmentId, setEstablishmentId] = useState(declaration?.establishmentId ?? "");
  const [role, setRole] = useState<DceEmitterRole>(declaration?.emitterRole ?? "proprio");
  const [senderId, setSenderId] = useState(declaration?.senderPartyId ?? "");
  const [recipientId, setRecipientId] = useState(declaration?.recipientPartyId ?? "");
  // FUSO-3: a data do fato nasce no dia do ESTABELECIMENTO que emite e acompanha a troca dele e a virada do dia até a pessoa escolher a dela;
  // declaração já gravada mantém a data.
  const chosenEstablishment = establishmentId || active[0]?.id || "";
  const day = useBusinessDay({ timeZone: active.find((item) => item.id === chosenEstablishment)?.timeZone });
  const [chosenFactDate, setFactDate] = useState<string | null>(declaration?.factDate ?? null);
  const factDate = chosenFactDate ?? day.today;
  const [items, setItems] = useState<ItemDraft[]>(declaration
    ? declaration.items.map((item) => ({ description: item.description, ncm: item.ncm ?? "", quantity: item.quantityDec, value: centsToInput(item.unitValueCents) }))
    : [emptyItem()]);
  const [mode, setMode] = useState<DceTransportMode>(declaration?.transport.mode ?? "correios");
  const [carrierCnpj, setCarrierCnpj] = useState(declaration?.transport.carrierCnpj ?? "");
  const [site, setSite] = useState(declaration?.marketplaceSite ?? "");
  const [info, setInfo] = useState(declaration?.additionalInfo ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  if (!open) return null;

  const setItem = (index: number, patch: Partial<ItemDraft>) => setItems((current) => current.map((item, position) => (position === index ? { ...item, ...patch } : item)));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const next: Record<string, string> = {};
    if (!chosenEstablishment) next.establishment = "Escolha o estabelecimento que emite.";
    if (role !== "proprio" && !senderId) next.sender = "Escolha o remetente.";
    if (!recipientId) next.recipient = "Escolha o destinatário.";
    if (!factDate) next.factDate = "Informe a data do fato.";
    if (role === "marketplace" && site.trim() === "") next.site = "Informe o site do marketplace.";
    if (mode === "transportadora" && digitsOnly(carrierCnpj).length !== 14) next.carrier = "Informe o CNPJ da transportadora (14 dígitos).";
    const built: DceDeclarationInput["items"] = [];
    items.forEach((item, index) => {
      const quantity = parseQuantity(item.quantity);
      const cents = parseMoneyToCents(item.value);
      if (item.description.trim() === "") next[`description-${index}`] = `Descreva o item ${index + 1}.`;
      if (quantity === null) next[`quantity-${index}`] = `Informe a quantidade do item ${index + 1} (até 4 casas decimais).`;
      if (cents === null) next[`value-${index}`] = `Informe o valor unitário do item ${index + 1} (ex.: 12,50).`;
      if (quantity !== null && cents !== null && item.description.trim() !== "") {
        built.push({ description: item.description.trim(), ncm: item.ncm.trim() === "" ? null : digitsOnly(item.ncm), quantityDec: quantity, unitValueCents: cents, additionalInfo: null });
      }
    });
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const body: DceDeclarationInput = {
      establishmentId: chosenEstablishment,
      emitterRole: role,
      senderPartyId: role === "proprio" ? null : senderId,
      recipientPartyId: recipientId,
      factDate: chosenFactDate ?? day.todayNow(),
      items: built,
      transport: { mode, carrierCnpj: mode === "transportadora" ? digitsOnly(carrierCnpj) : null },
      additionalInfo: info.trim() === "" ? null : info.trim(),
      marketplaceSite: role === "marketplace" ? site.trim() : null,
    };
    busyRef.current = true;
    setProblem(null);
    try {
      await save.mutateAsync(declaration ? { id: declaration.id, body } : { body });
      onSaved();
    } catch (failure) {
      setProblem(dceErrorInfo(failure));
    } finally {
      busyRef.current = false;
    }
  };

  const error = (key: string) => (errors[key] ? <p className={FIELD_ERROR_CLASS}>{errors[key]}</p> : null);
  const invalid = (key: string) => (errors[key] ? true : undefined);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{declaration ? "Editar declaração de conteúdo" : "Nova declaração de conteúdo"}</DialogTitle>
          <DialogDescription>A DC-e declara o que se transporta quando nota fiscal não é exigida; não tem imposto e não substitui a nota fiscal.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} noValidate aria-label="Declaração de conteúdo" className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {active.length > 1 ? (
              <Field label="Estabelecimento">
                <NativeSelect value={chosenEstablishment} onChange={(event) => setEstablishmentId(event.target.value)} aria-invalid={invalid("establishment")}>
                  {active.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </NativeSelect>
              </Field>
            ) : null}
            {/* FIX-O9 (19): sem estabelecimento ativo o Salvar avisa em vez de não fazer nada. */}
            {errors.establishment ? <div className="sm:col-span-2">{error("establishment")}</div> : null}
            <Field label="Quem assina a DC-e">
              <NativeSelect value={role} onChange={(event) => setRole(event.target.value as DceEmitterRole)}>
                {DCE_EMITTER_ROLES.map((item) => <option key={item} value={item}>{DCE_ROLE_LABEL[item]}</option>)}
              </NativeSelect>
            </Field>
            {role !== "proprio" ? (
              <div className="space-y-1">
                <Field label="Remetente">
                  <NativeSelect value={senderId} onChange={(event) => setSenderId(event.target.value)} aria-invalid={invalid("sender")}>
                    <option value="">Escolha a pessoa</option>
                    {(parties.data ?? []).map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                  </NativeSelect>
                </Field>
                {error("sender")}
              </div>
            ) : null}
            <div className="space-y-1">
              <Field label="Destinatário">
                <NativeSelect value={recipientId} onChange={(event) => setRecipientId(event.target.value)} aria-invalid={invalid("recipient")}>
                  <option value="">Escolha a pessoa</option>
                  {(parties.data ?? []).map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                </NativeSelect>
              </Field>
              {error("recipient")}
            </div>
            <div className="space-y-1">
              <BusinessDayNotice day={day} /><Field label="Data do fato"><Input type="date" value={factDate} onChange={(event) => setFactDate(event.target.value)} aria-invalid={invalid("factDate")} /></Field>
              {error("factDate")}
            </div>
          </div>
          {role === "proprio" ? <p className="text-xs text-muted-foreground">Na emissão própria o remetente é o próprio estabelecimento.</p> : null}
          {role === "marketplace" ? (
            <div className="space-y-1">
              <Field label="Site do marketplace"><Input value={site} maxLength={120} onChange={(event) => setSite(event.target.value)} aria-invalid={invalid("site")} /></Field>
              {error("site")}
            </div>
          ) : null}

          <fieldset className="space-y-3">
            <legend className="font-semibold">Itens da declaração</legend>
            {items.map((item, index) => (
              <div key={index} className="space-y-2 rounded-md border border-border p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1 sm:col-span-2">
                    <Field label={`Descrição do item ${index + 1}`}><Input value={item.description} maxLength={160} autoComplete="off" onChange={(event) => setItem(index, { description: event.target.value })} aria-invalid={invalid(`description-${index}`)} /></Field>
                    {error(`description-${index}`)}
                  </div>
                  <div className="space-y-1">
                    <Field label={`Quantidade do item ${index + 1}`}><Input inputMode="decimal" value={item.quantity} autoComplete="off" onChange={(event) => setItem(index, { quantity: event.target.value })} aria-invalid={invalid(`quantity-${index}`)} /></Field>
                    {error(`quantity-${index}`)}
                  </div>
                  <div className="space-y-1">
                    <Field label={`Valor unitário do item ${index + 1} (R$)`}><Input inputMode="decimal" value={item.value} autoComplete="off" onChange={(event) => setItem(index, { value: event.target.value })} aria-invalid={invalid(`value-${index}`)} /></Field>
                    {error(`value-${index}`)}
                  </div>
                  <Field label={`NCM do item ${index + 1} (opcional)`}><Input inputMode="numeric" value={item.ncm} maxLength={10} onChange={(event) => setItem(index, { ncm: event.target.value })} /></Field>
                </div>
                {items.length > 1 ? (
                  <Button type="button" size="sm" variant="outline" aria-label={`Remover o item ${index + 1}`} onClick={() => setItems((current) => current.filter((_, position) => position !== index))}><Trash2 aria-hidden="true" />Remover</Button>
                ) : null}
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" onClick={() => setItems((current) => [...current, emptyItem()])}><Plus aria-hidden="true" />Adicionar item</Button>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Transporte">
              <NativeSelect value={mode} onChange={(event) => setMode(event.target.value as DceTransportMode)}>
                {DCE_TRANSPORT_MODES.map((item) => <option key={item} value={item}>{DCE_MODE_LABEL[item]}</option>)}
              </NativeSelect>
            </Field>
            {mode === "transportadora" ? (
              <div className="space-y-1">
                <Field label="CNPJ da transportadora"><Input inputMode="numeric" value={carrierCnpj} maxLength={18} onChange={(event) => setCarrierCnpj(event.target.value)} aria-invalid={invalid("carrier")} /></Field>
                {error("carrier")}
              </div>
            ) : null}
          </div>
          <Field label="Informações complementares (opcional)"><Textarea value={info} maxLength={5000} rows={3} onChange={(event) => setInfo(event.target.value)} /></Field>

          {problem ? <TransportProblemAlert info={problem} /> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="submit" disabled={save.isPending || establishments.isPending} aria-busy={save.isPending}>
              {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Salvar declaração
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
