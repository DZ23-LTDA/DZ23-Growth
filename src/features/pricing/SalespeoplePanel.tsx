import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { TeamApiClient } from "@/services/team.service";

import {
  PRICING_LIMITS,
  bpToPercentText,
  createSalesperson,
  deleteSalesperson,
  formatPercent,
  listSalespeople,
  parsePercentToBp,
  pricingErrorInfo,
  updateSalesperson,
  type Salesperson,
  type SalespersonBody,
} from "./api";
import { pricingKeys } from "./keys";
import { usePricingCompanyId } from "./pricing-hooks";
import { ConfirmDelete, StatusBadge, TextField } from "./pricing-ui";

export interface SalespeoplePanelProps {
  /** Gravar exige configurações: editar (o servidor confere de novo). */
  canEdit: boolean;
}

interface SalespersonFormValues {
  name: string;
  email: string;
  userId: string;
  commission: string;
  active: boolean;
}

const EMPTY_PERSON: SalespersonFormValues = { name: "", email: "", userId: "", commission: "", active: true };

function formFromPerson(person: Salesperson): SalespersonFormValues {
  return {
    name: person.name,
    email: person.email ?? "",
    userId: person.userId ?? "",
    commission: person.defaultCommissionBp === undefined ? "" : bpToPercentText(person.defaultCommissionBp),
    active: person.active,
  };
}

type PersonTarget = { kind: "new" } | { kind: "edit"; person: Salesperson };

/**
 * F2-G4 — Configurações › Vendas › Vendedores: nome, e-mail, vínculo opcional a um usuário da
 * empresa (só membro ativo; o servidor confere e responde 422 se não for) e comissão padrão, usada
 * quando nenhuma regra de comissão vale para a venda.
 */
export function SalespeoplePanel({ canEdit }: SalespeoplePanelProps) {
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  const people = useQuery({ queryKey: pricingKeys.salespeople(companyId), queryFn: listSalespeople });
  const [target, setTarget] = useState<PersonTarget | null>(null);
  const [toDelete, setToDelete] = useState<Salesperson | null>(null);
  const remove = useMutation({ mutationFn: (id: string) => deleteSalesperson(id) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: pricingKeys.all(companyId) });

  const confirmDelete = async () => {
    if (!toDelete) return;
    try {
      await remove.mutateAsync(toDelete.id);
      toast.success("Vendedor excluído.");
    } catch (error) {
      toast.error(pricingErrorInfo(error).message);
    } finally {
      setToDelete(null);
      void refresh();
    }
  };

  const columns: DataTableColumn<Salesperson>[] = [
    { id: "nome", header: "Nome", cell: (person) => <span className="font-medium text-foreground">{person.name}</span> },
    { id: "email", header: "E-mail", cell: (person) => person.email ?? "—" },
    { id: "usuario", header: "Usuário do sistema", cell: (person) => (person.userId ? "Vinculado" : "Sem usuário") },
    { id: "comissao", header: "Comissão padrão", cell: (person) => (person.defaultCommissionBp === undefined ? "—" : formatPercent(person.defaultCommissionBp)), className: "tabular-nums" },
    { id: "situacao", header: "Situação", cell: (person) => <StatusBadge active={person.active} /> },
  ];
  if (canEdit) {
    columns.push({
      id: "acoes",
      header: "Ações",
      cell: (person) => (
        <span className="flex gap-1">
          <Button type="button" size="icon" variant="ghost" aria-label={`Editar ${person.name}`} onClick={() => setTarget({ kind: "edit", person })}>
            <Pencil className="size-4" aria-hidden="true" />
          </Button>
          <Button type="button" size="icon" variant="ghost" aria-label={`Excluir ${person.name}`} onClick={() => setToDelete(person)}>
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </span>
      ),
    });
  }

  let body;
  if (people.isPending) body = <ScreenState kind="loading" title="Carregando os vendedores…" />;
  else if (people.isError) body = <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void people.refetch() }} />;
  else {
    body = (
      <DataTable<Salesperson>
        label="Vendedores"
        columns={columns}
        rows={people.data}
        getRowId={(person) => person.id}
        state="ready"
        emptyState={(
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhum vendedor"
            description={canEdit ? "Cadastre quem vende para ligar a venda à comissão certa." : "Ninguém cadastrado como vendedor ainda."}
          />
        )}
      />
    );
  }

  return (
    <section aria-labelledby="vendedores-titulo" className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2 id="vendedores-titulo" className="text-lg font-semibold text-foreground">Vendedores</h2>
          <p className="text-sm text-muted-foreground">Vincule ao usuário do sistema para a pessoa ver as próprias vendas e comissões.</p>
        </div>
        {canEdit ? (
          <Button type="button" onClick={() => setTarget({ kind: "new" })}>
            <Plus className="mr-1 size-4" aria-hidden="true" />
            Novo vendedor
          </Button>
        ) : null}
      </div>
      {body}
      {canEdit && target ? (
        <SalespersonForm
          key={target.kind === "edit" ? target.person.id : "novo"}
          person={target.kind === "edit" ? target.person : null}
          onClose={() => setTarget(null)}
          onChanged={() => void refresh()}
        />
      ) : null}
      <ConfirmDelete
        open={toDelete !== null}
        title={`Excluir ${toDelete?.name ?? "vendedor"}?`}
        description="As vendas e comissões já registradas continuam com o nome dele. Para só tirar das próximas vendas, desmarque “Vendedor ativo”."
        pending={remove.isPending}
        onCancel={() => setToDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  );
}

function SalespersonForm({ person, onClose, onChanged }: { person: Salesperson | null; onClose: () => void; onChanged: () => void }) {
  const baseId = useId();
  const companyId = usePricingCompanyId();
  const initial = useMemo(() => (person ? formFromPerson(person) : EMPTY_PERSON), [person]);
  const form = useDraftForm<SalespersonFormValues>({ formKey: person ? `vendedor:editar:${person.id}` : "vendedor:novo", initial });
  const { values, setValues } = form;
  const members = useQuery({ queryKey: pricingKeys.members(companyId), queryFn: () => TeamApiClient.list(), staleTime: 5 * 60_000, retry: false });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const keeper = useRef(createIdempotencyKeeper("vendedor"));
  const save = useMutation({
    mutationFn: (input: { body: SalespersonBody; key: string }) =>
      person
        ? updateSalesperson(person.id, {
            name: input.body.name,
            userId: input.body.userId ?? null,
            email: input.body.email ?? null,
            defaultCommissionBp: input.body.defaultCommissionBp ?? null,
            active: input.body.active,
          })
        : createSalesperson(input.body, input.key),
  });

  useEffect(() => {
    if (focusTick === 0) return;
    containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const set = <K extends keyof SalespersonFormValues>(key: K, value: SalespersonFormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const activeMembers = (members.data ?? []).filter((member) => member.status === "Ativo");
  const linkedOutside = values.userId !== "" && members.isSuccess && !activeMembers.some((member) => member.id === values.userId);
  const close = () => form.requestClose(onClose);

  const submit = async () => {
    setProblem(null);
    const found: Record<string, string> = {};
    const name = values.name.trim();
    const email = values.email.trim();
    if (!name) found.name = "Digite o nome do vendedor.";
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) found.email = "Digite um e-mail válido (ex.: nome@empresa.com.br).";
    let commissionBp: number | undefined;
    if (values.commission.trim()) {
      const parsed = parsePercentToBp(values.commission, PRICING_LIMITS.percent);
      if ("error" in parsed) found.commission = parsed.error;
      else commissionBp = parsed.bp;
    }
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    const body: SalespersonBody = {
      name,
      ...(values.userId ? { userId: values.userId } : {}),
      ...(email ? { email } : {}),
      ...(commissionBp === undefined ? {} : { defaultCommissionBp: commissionBp }),
      active: values.active,
    };
    try {
      await save.mutateAsync({ body, key: keeper.current.keyFor(draftSignature(body)) });
      keeper.current.reset();
      form.clearOnSave();
      toast.success("Vendedor salvo.");
      onChanged();
      onClose();
    } catch (error) {
      const info = pricingErrorInfo(error);
      if (info.notFound && info.serverCode === "SALESPERSON_NOT_FOUND") {
        toast.error(info.message);
        form.clearOnSave();
        onChanged();
        onClose();
        return;
      }
      if (info.field) setErrors({ [info.field]: info.message });
      else setProblem(info.message);
      setFocusTick((tick) => tick + 1);
    }
  };

  const userErrorId = `${baseId}-usuario-erro`;
  const userHelpId = `${baseId}-usuario-ajuda`;
  let userHelp = "Só aparecem usuários ativos desta empresa.";
  if (members.isError) userHelp = "Não foi possível carregar os usuários agora. Você pode salvar sem vínculo e vincular depois.";
  else if (linkedOutside) userHelp = "O usuário vinculado não está mais ativo nesta empresa. Escolha outro ou deixe sem usuário.";

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={save.isPending} onClick={close}>Cancelar</Button>
      <Button type="button" disabled={save.isPending} onClick={() => void submit()}>
        {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar
      </Button>
    </>
  );

  return (
    <>
      <SidePanel open onOpenChange={(next) => (next ? undefined : close())} title={person ? `Editar ${person.name}` : "Novo vendedor"} footer={footer}>
        <div ref={containerRef}>
          <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
            <TextField id={`${baseId}-nome`} label="Nome" value={values.name} maxLength={500} error={errors.name} onChange={(value) => set("name", value)} />
            <TextField id={`${baseId}-email`} type="email" inputMode="email" label="E-mail (opcional)" value={values.email} maxLength={254} error={errors.email} onChange={(value) => set("email", value)} />
            <div className="space-y-1">
              <Field label="Usuário do sistema" id={`${baseId}-usuario`}>
                <NativeSelect
                  id={`${baseId}-usuario`}
                  value={values.userId}
                  aria-invalid={errors.userId ? true : undefined}
                  aria-describedby={describedBy(userHelpId, errors.userId && userErrorId)}
                  onChange={(event) => set("userId", event.target.value)}
                >
                  <option value="">Sem usuário (não entra no sistema)</option>
                  {activeMembers.map((member) => (
                    <option key={member.id} value={member.id}>{`${member.name} (${member.email})`}</option>
                  ))}
                  {values.userId && !activeMembers.some((member) => member.id === values.userId) ? (
                    <option value={values.userId}>Usuário vinculado (não está ativo)</option>
                  ) : null}
                </NativeSelect>
              </Field>
              <p id={userHelpId} className="text-xs text-muted-foreground">{userHelp}</p>
              <FieldError id={userErrorId} message={errors.userId} />
            </div>
            <TextField
              id={`${baseId}-comissao`}
              label="Comissão padrão (%)"
              value={values.commission}
              inputMode="decimal"
              placeholder="Ex.: 5"
              help="Vale quando nenhuma regra de comissão se aplica. Deixe vazio para não pagar comissão padrão."
              error={errors.commission}
              onChange={(value) => set("commission", value)}
            />
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <input type="checkbox" className="size-4" checked={values.active} onChange={(event) => set("active", event.target.checked)} />
              Vendedor ativo
            </label>
          </form>
        </div>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
