import { Loader2 } from "lucide-react";
import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { SearchPicker } from "@/features/sales/SearchPicker";

import { EDITABLE_STATUSES, serviceOrderErrorInfo, type ServiceOrder, type ServiceOrderBody, type ServiceOrderDetail } from "./api";
import { useCustomerNames, useCustomerOptions, useOpenServiceOrder, useOwnOnlyServiceOrders, useUpdateServiceOrder } from "./hooks";
import { ErrorNote } from "./ErrorNote";
import { draftsFromOrder, validateDrafts, type ItemDraft, type ItemProblems } from "./item-drafts";
import { ServiceOrderItems } from "./ServiceOrderItems";
import { TechnicianSelect } from "./TechnicianSelect";

type Equipment = { description: string; serial?: string | null } | null;

/** Mesmo equipamento campo a campo (a ordem das chaves do servidor não importa; série vazia = sem série). */
function sameEquipment(left: Equipment | undefined, right: Equipment | undefined): boolean {
  if (!left || !right) return !left && !right;
  return left.description === right.description && (left.serial ?? null) === (right.serial ?? null);
}

export interface ServiceOrderFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Sem a OS, abre uma nova; com ela, edita (só até a execução). */
  order?: ServiceOrderDetail | ServiceOrder;
  onSaved?: (order: ServiceOrder) => void;
}

/**
 * F5-E5 — abrir e editar a ordem de serviço: cliente, equipamento, problema relatado, diagnóstico, técnico e itens. A chave de
 * repetição nasce com o conteúdo do pedido (o mesmo pedido, a mesma chave: clique duplo e rede que caiu não duplicam a OS). Na
 * edição vai a versão que a tela leu (`expectedVersion`): outra pessoa mexeu → 409 e a pessoa reabre a OS.
 */
export function ServiceOrderForm({ open, onOpenChange, order, onSaved }: ServiceOrderFormProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{order ? `Editar ${order.number}` : "Nova ordem de serviço"}</DialogTitle>
          <DialogDescription>{order ? "Confira o que mudou antes de salvar." : "Informe o cliente e o problema; os itens podem entrar agora ou depois."}</DialogDescription>
        </DialogHeader>
        <FormBody order={order} onClose={() => onOpenChange(false)} {...(onSaved ? { onSaved } : {})} />
      </DialogContent>
    </Dialog>
  );
}

function FormBody({ order, onClose, onSaved }: { order: ServiceOrderFormProps["order"]; onClose: () => void; onSaved?: (order: ServiceOrder) => void }) {
  const { can } = useAccess();
  const editing = order !== undefined;
  const locked = order !== undefined && !EDITABLE_STATUSES.includes(order.status);
  const names = useCustomerNames(order ? [order.customerPartyId] : []);
  // "Só os seus": abrir a OS com qualquer técnico pode (ela nasce sua); trocar o técnico de uma OS existente, não.
  const technicianLocked = useOwnOnlyServiceOrders() && editing;
  const open = useOpenServiceOrder();
  const update = useUpdateServiceOrder(order?.id ?? "");
  const [keeper] = useState(() => createIdempotencyKeeper("abrir-os"));

  const [customerId, setCustomerId] = useState<string | null>(order?.customerPartyId ?? null);
  const [customerText, setCustomerText] = useState<string | null>(null);
  const [equipment, setEquipment] = useState(order?.equipment?.description ?? "");
  const [serial, setSerial] = useState(order?.equipment?.serial ?? "");
  const [reportedIssue, setReportedIssue] = useState(order?.reportedIssue ?? "");
  const [diagnosis, setDiagnosis] = useState(order?.diagnosis ?? "");
  const [technician, setTechnician] = useState(order?.technicianMemberId ?? "");
  const [drafts, setDrafts] = useState<ItemDraft[]>(() => (order ? draftsFromOrder(order.items) : []));
  const [problems, setProblems] = useState<ReadonlyMap<string, ItemProblems>>(new Map());
  const [fieldErrors, setFieldErrors] = useState<{ customer?: string; issue?: string; equipment?: string }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const shownCustomer = customerText ?? (customerId ? names.get(customerId) ?? "" : "");

  const submit = async () => {
    if (busy) return;
    setFailure(null);
    const checked = validateDrafts(drafts);
    const errors: { customer?: string; issue?: string; equipment?: string } = {};
    if (customerId === null) errors.customer = "Escolha o cliente.";
    if (reportedIssue.trim() === "") errors.issue = "Conte o problema relatado pelo cliente.";
    // Série sem equipamento: o servidor guardaria a OS sem a série. Melhor pedir o equipamento do que perder o número.
    if (equipment.trim() === "" && serial.trim() !== "") errors.equipment = "Informe o equipamento para guardar o número de série.";
    setProblems(checked.problems);
    setFieldErrors(errors);
    if (!checked.ok || customerId === null || errors.issue || errors.equipment) return;

    const equipmentBody = equipment.trim() === "" ? null : { description: equipment.trim(), serial: serial.trim() === "" ? null : serial.trim() };
    const body: ServiceOrderBody = {
      customerPartyId: customerId,
      technicianMemberId: technician === "" ? null : technician,
      equipment: equipmentBody,
      reportedIssue: reportedIssue.trim(),
      diagnosis: diagnosis.trim() === "" ? null : diagnosis.trim(),
      items: checked.inputs,
    };
    setBusy(true);
    try {
      if (order) {
        const patch: Partial<ServiceOrderBody> = { items: body.items };
        if (customerId !== order.customerPartyId) patch.customerPartyId = customerId;
        if (!technicianLocked && body.technicianMemberId !== order.technicianMemberId) patch.technicianMemberId = body.technicianMemberId;
        if (body.reportedIssue !== order.reportedIssue) patch.reportedIssue = body.reportedIssue;
        if (body.diagnosis !== order.diagnosis) patch.diagnosis = body.diagnosis;
        if (!sameEquipment(body.equipment, order.equipment)) patch.equipment = body.equipment;
        const saved = await update.mutateAsync({ patch, expectedVersion: order.version });
        onSaved?.(saved);
      } else {
        const result = await open.mutateAsync({ body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) });
        onSaved?.(result.order);
      }
      onClose();
    } catch (error) {
      const info = serviceOrderErrorInfo(error, "Não foi possível salvar a ordem de serviço. Tente de novo.");
      setFailure(info.stale ? `${info.message} Feche e abra a OS de novo para ver a versão mais recente.` : info.message);
    } finally {
      setBusy(false);
    }
  };

  if (locked) {
    return (
      <>
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{`A OS ${order.number} está ${order.status === "cancelada" ? "cancelada" : "fora da edição"}: o conteúdo só muda até a execução. Para outra mudança, abra uma nova OS.`}</p>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  return (
    <>
      <div className="space-y-4">
        {can("customers") ? <SearchPicker
          label="Cliente"
          value={shownCustomer}
          chosen={customerId !== null}
          onChange={(text) => { setCustomerText(text); setCustomerId(null); }}
          useResults={useCustomerOptions}
          onPick={(option) => { setCustomerId(option.id); setCustomerText(option.label); }}
          listLabel="Clientes encontrados"
          placeholder="Digite o nome do cliente"
          {...(fieldErrors.customer ? { error: fieldErrors.customer } : {})}
        /> : <RestrictedField label="Cliente" what={editing ? "você não vê os clientes; o da OS fica como está" : "você não vê os clientes, e a OS precisa de um"} error={fieldErrors.customer} />}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Equipamento">
            <Input value={equipment} maxLength={200} onChange={(event) => setEquipment(event.target.value)} />
          </Field>
          <Field label="Número de série">
            <Input value={serial} maxLength={100} onChange={(event) => setSerial(event.target.value)} />
          </Field>
        </div>
        {fieldErrors.equipment ? <p role="alert" className="text-sm text-danger">{fieldErrors.equipment}</p> : null}
        <Field label="Problema relatado">
          <Textarea value={reportedIssue} maxLength={2000} rows={3} aria-invalid={fieldErrors.issue ? true : undefined} onChange={(event) => setReportedIssue(event.target.value)} />
        </Field>
        {fieldErrors.issue ? <p role="alert" className="text-sm text-danger">{fieldErrors.issue}</p> : null}
        <Field label="Diagnóstico">
          <Textarea value={diagnosis} maxLength={4000} rows={2} onChange={(event) => setDiagnosis(event.target.value)} />
        </Field>
        <TechnicianSelect
          value={technician}
          onChange={setTechnician}
          emptyLabel="Sem técnico"
          currentName={order?.technicianName ?? null}
          disabled={technicianLocked}
          {...(technicianLocked ? { hint: "Só quem vê todas as ordens de serviço troca o técnico de uma OS aberta." } : {})}
        />
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Itens</h3>
          <ServiceOrderItems drafts={drafts} onChange={setDrafts} problems={problems} />
        </div>
        {failure ? <ErrorNote>{failure}</ErrorNote> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={busy} aria-busy={busy} onClick={() => void submit()}>
          {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          {editing ? "Salvar alterações" : "Abrir OS"}
        </Button>
      </DialogFooter>
    </>
  );
}
