import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Plus, ShieldCheck, Trash2, X } from "lucide-react";

import { supportsOwnOnly, type AccessAction, type AccessResource } from "../../../backend/shared/src/access-control";
import { PageHeader } from "@/components/ds/PageHeader";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { ScreenState } from "@/components/ds/ScreenState";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useTenant } from "@/hooks/useTenant";
import { ApiError } from "@/lib/http/ApiError";
import { restrictedText } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { AccessProfilesApiClient, type AccessProfileDto } from "@/services/access-profiles.service";
import { listBankAccounts } from "@/features/banking/api";
import { listCostCenters } from "@/features/finance-settings/api";
import { TeamApiClient } from "@/services/team.service";

import { TeamSecondFactorSection } from "./TeamSecondFactorSection";
import {
  ACTION_LABELS,
  COMPANY_WIDE_NOTE,
  MATRIX_ACTIONS,
  MATRIX_RESOURCES,
  RESOURCE_LABELS,
  UNIT_REACH_NOTE,
  areaNames,
  closedByOwnOnly,
  draftFromProfile,
  duplicateDraft,
  emptyDraft,
  explainAccessProfileError,
  hasAction,
  isOwnOnly,
  previewVisibleScreens,
  resolveClosedArea,
  toggleAction,
  toggleOwnOnly,
  toInput,
  type ExplainedError,
  type ProfileDraft,
} from "./access-profiles-model";

/**
 * F1-C5 — "Usuários e perfis": perfis de acesso da empresa (matriz recurso × ações, "só os próprios
 * registros", escopo por conta bancária e centro de custo, duplicar, prévia) e o perfil de cada
 * pessoa. Tudo é decidido e validado no servidor (F1-C4); cada erro mostra o motivo e o que fazer.
 * A rota fica atrás de `AccessGate resource="users" action="edit"`.
 */
export function AccessProfilesPage() {
  usePageTitle("Usuários e perfis");
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [editorError, setEditorError] = useState<ExplainedError | null>(null);
  const [notice, setNotice] = useState("");

  // FIX-J2: contas e centros de custo só são pedidos a quem os vê; no editor, o motivo aparece no lugar da lista.
  const { can } = useAccess();
  const canCostCenters = can("finance_receivables") || can("finance_payables") || can("finance_setup");
  const canBankAccounts = can("bank_accounts");

  const profilesKey = ["access-profiles", companyId] as const;
  const profilesQuery = useQuery({ queryKey: profilesKey, queryFn: () => AccessProfilesApiClient.list() });
  const costCentersQuery = useQuery({
    queryKey: ["access-profiles", companyId, "cost-centers"],
    queryFn: () => listCostCenters(),
    enabled: draft !== null && canCostCenters,
  });
  // F3-J2: as contas bancárias da F3 entram no escopo do perfil (antes só apareciam as que o perfil já tinha).
  const bankAccountsQuery = useQuery({
    queryKey: ["access-profiles", companyId, "bank-accounts"],
    queryFn: () => listBankAccounts(),
    enabled: draft !== null && canBankAccounts,
  });

  const openDraft = (next: ProfileDraft | null) => {
    setDraft(next);
    setEditorError(null);
  };

  const saveMutation = useMutation({
    mutationFn: async (current: ProfileDraft) => {
      const input = toInput(current);
      return current.id ? AccessProfilesApiClient.update(current.id, input) : AccessProfilesApiClient.create(input);
    },
    onSuccess: async (saved, current) => {
      setDraft(draftFromProfile(saved));
      setEditorError(null);
      setNotice(`Perfil "${saved.name}" salvo.${current.id ? " Se as permissões mudaram, quem usa este perfil vai precisar entrar de novo." : ""}`);
      await queryClient.invalidateQueries({ queryKey: profilesKey });
    },
    onError: (error) => setEditorError(explainAccessProfileError(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => AccessProfilesApiClient.remove(id),
    onSuccess: async () => {
      const name = draft?.name ?? "";
      setDraft(null);
      setEditorError(null);
      setNotice(`Perfil "${name}" excluído.`);
      await queryClient.invalidateQueries({ queryKey: profilesKey });
    },
    onError: (error) => setEditorError(explainAccessProfileError(error)),
  });

  const profiles = profilesQuery.data ?? [];

  // F1-B7: o cabeçalho (um só h1) fica na tela em todos os estados; o corpo segue a lista de perfis.
  const header = (
    <PageHeader
      title="Usuários e perfis"
      description="Defina o que cada perfil pode ver e fazer e qual perfil cada pessoa usa. O servidor aplica estas regras em todo lugar: telas, busca e totais."
      actions={
        profilesQuery.isSuccess ? (
          <Button type="button" onClick={() => openDraft(emptyDraft())}>
            <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Novo perfil
          </Button>
        ) : undefined
      }
    />
  );

  if (profilesQuery.isPending) {
    return (
      <div className="space-y-6">
        {header}
        <ScreenState kind="loading" title="Carregando os perfis de acesso…" />
      </div>
    );
  }
  if (profilesQuery.isError) {
    const forbidden = profilesQuery.error instanceof ApiError && profilesQuery.error.code === "forbidden";
    return (
      <div className="space-y-6">
        {header}
        {forbidden ? (
          <ScreenState
            kind="forbidden"
            description="O seu perfil não pode gerenciar usuários e perfis. Peça acesso a quem administra a empresa."
            action={{ label: "Voltar ao Início", to: "/dashboard" }}
          />
        ) : (
          <ScreenState
            kind="error"
            title="Não foi possível carregar os perfis"
            description="O servidor não respondeu. Confira a internet e tente de novo."
            action={{ label: "Tentar de novo", onClick: () => void profilesQuery.refetch() }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}
      {profiles.length === 0 ? (
        <ScreenState
          kind="empty"
          title="Nenhum perfil de acesso ainda"
          description="Crie um perfil para dizer o que cada pessoa da equipe pode ver e fazer."
          action={{ label: "Novo perfil", onClick: () => openDraft(emptyDraft()) }}
        />
      ) : null}

      <p role="status" aria-live="polite" className={notice ? "rounded-md border border-border bg-secondary/40 px-3 py-2 text-sm" : "sr-only"}>
        {notice}
      </p>

      <p className="text-sm text-muted-foreground">{UNIT_REACH_NOTE}</p>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <section aria-labelledby="perfis-titulo" className="space-y-3">
          <h2 id="perfis-titulo" className="text-base font-semibold">Perfis</h2>
          <ul aria-label="Perfis de acesso" className="space-y-2">
            {profiles.map((profile) => (
              <li key={profile.id} className="rounded-lg border border-border bg-card p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{profile.name}</span>
                  {profile.isSystem ? <Badge variant="secondary">Perfil pronto</Badge> : null}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{memberCountLabel(profile.memberCount)}</p>
                {closedByOwnOnly(profile.grants).length > 0 ? (
                  <p className="mt-1 text-xs font-medium text-destructive">Precisa da sua escolha: {areaNames(closedByOwnOnly(profile.grants))}</p>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  aria-label={`Abrir ${profile.name}`}
                  onClick={() => openDraft(draftFromProfile(profile))}
                >
                  Abrir
                </Button>
              </li>
            ))}
          </ul>
        </section>

        <div className="min-w-0 space-y-6">
          {draft ? (
            <ProfileEditor
              draft={draft}
              error={editorError}
              saving={saveMutation.isPending}
              deleting={deleteMutation.isPending}
              costCenters={costCentersQuery.data ?? []}
              costCentersFailed={costCentersQuery.isError}
              costCentersHidden={!canCostCenters}
              bankAccounts={(bankAccountsQuery.data ?? []).map((account) => ({ id: account.id, name: account.name }))}
              bankAccountsFailed={bankAccountsQuery.isError}
              bankAccountsHidden={!canBankAccounts}
              onChange={setDraft}
              onSave={() => {
                setNotice("");
                if (!draft.name.trim()) {
                  setEditorError({ reason: "O perfil precisa de um nome.", next: "Escreva um nome, por exemplo \"Caixa da loja\", e salve de novo." });
                  return;
                }
                saveMutation.mutate(draft);
              }}
              onDuplicate={() => openDraft(duplicateDraft(draft))}
              onDelete={() => {
                setNotice("");
                if (draft.id) deleteMutation.mutate(draft.id);
              }}
              onClose={() => openDraft(null)}
            />
          ) : (
            <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
              Abra um perfil para ver o que ele permite, ou crie um novo. Perfis prontos não mudam: duplique e ajuste a cópia.
            </p>
          )}

          <MembersSection profiles={profiles} onNotice={setNotice} />
          <TeamSecondFactorSection companyId={companyId} />
        </div>
      </div>
    </div>
  );
}

function memberCountLabel(count: number | undefined): string {
  if (count === undefined) return "";
  if (count === 0) return "Ninguém usa este perfil";
  if (count === 1) return "1 pessoa usa este perfil";
  return `${count} pessoas usam este perfil`;
}

function ErrorBox({ error }: { error: ExplainedError }) {
  return (
    <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
      <p className="font-medium">{error.reason}</p>
      <p className="mt-0.5 text-muted-foreground">{error.next}</p>
    </div>
  );
}

interface ProfileEditorProps {
  draft: ProfileDraft;
  error: ExplainedError | null;
  saving: boolean;
  deleting: boolean;
  costCenters: ReadonlyArray<{ id: string; name: string }>;
  costCentersFailed: boolean;
  costCentersHidden: boolean;
  bankAccounts: ReadonlyArray<{ id: string; name: string }>;
  bankAccountsFailed: boolean;
  bankAccountsHidden: boolean;
  onChange: (draft: ProfileDraft) => void;
  onSave: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onClose: () => void;
}

function ProfileEditor(props: ProfileEditorProps) {
  const { draft, error, saving, deleting, costCenters, costCentersFailed, costCentersHidden, bankAccounts, bankAccountsFailed, bankAccountsHidden, onChange } = props;
  const nameId = useId();
  const readOnly = draft.isSystem;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const costCenterNames = useMemo(() => Object.fromEntries(costCenters.map((item) => [item.id, item.name])), [costCenters]);
  const preview = previewVisibleScreens(draft, { costCenters: costCenterNames });
  const title = draft.id ? draft.name || "Perfil" : "Novo perfil";

  return (
    <section aria-labelledby="editor-titulo" className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="editor-titulo" className="text-base font-semibold">{title}</h2>
          {readOnly ? (
            <p className="mt-1 text-sm text-muted-foreground">
              Perfil pronto: só para consulta. Para mudar, use "Duplicar perfil" e ajuste a cópia.
            </p>
          ) : null}
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={props.onClose} aria-label="Fechar perfil">
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      {error ? <ErrorBox error={error} /> : null}

      <div className="max-w-sm space-y-1.5">
        <Label htmlFor={nameId}>Nome do perfil</Label>
        <Input
          id={nameId}
          value={draft.name}
          maxLength={80}
          disabled={readOnly}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
        />
      </div>

      {draft.isOwnerPreset ? (
        <p className="flex items-center gap-2 text-sm">
          <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
          O Dono pode tudo na empresa, inclusive dar e tirar acesso.
        </p>
      ) : null}

      <ClosedAreas draft={draft} onChange={onChange} />

      <p className="text-sm text-muted-foreground">{COMPANY_WIDE_NOTE}</p>

      <PermissionMatrix draft={draft} readOnly={readOnly} onChange={onChange} />

      <ScopeEditor
        legend="Contas bancárias"
        allLabel="Todas as contas bancárias"
        someLabel="Só as contas bancárias escolhidas"
        itemLabel="Conta bancária"
        value={draft.scopes.bankAccountIds}
        // F3-J2: as contas cadastradas (F3) e, se o perfil guarda alguma que não veio na lista, ela também.
        options={[
          ...bankAccounts,
          ...(draft.scopes.bankAccountIds === "all" ? [] : draft.scopes.bankAccountIds)
            .filter((id) => !bankAccounts.some((account) => account.id === id))
            .map((id, index) => ({ id, name: bankAccountsHidden ? `Conta ${index + 1} já escolhida (nome restrito ao seu perfil)` : id })),
        ]}
        emptyHint={bankAccountsHidden ? restrictedText("você não vê as contas bancárias, então não dá para escolher contas") : bankAccountsFailed
          ? "Não foi possível carregar as contas bancárias. Feche e abra o perfil para tentar de novo."
          : "Ainda não há contas bancárias cadastradas. Cadastre em Contas bancárias."}
        readOnly={readOnly}
        onChange={(bankAccountIds) => onChange({ ...draft, scopes: { ...draft.scopes, bankAccountIds } })}
      />
      <ScopeEditor
        legend="Centros de custo"
        allLabel="Todos os centros de custo"
        someLabel="Só os centros de custo escolhidos"
        itemLabel="Centro de custo"
        value={draft.scopes.costCenterIds}
        options={costCentersHidden && draft.scopes.costCenterIds !== "all"
          ? draft.scopes.costCenterIds.map((id, index) => ({ id, name: `Centro de custo ${index + 1} já escolhido (nome restrito ao seu perfil)` }))
          : costCenters}
        emptyHint={costCentersHidden ? restrictedText("você não vê os centros de custo, então não dá para escolher centros") : costCentersFailed
          ? "Não foi possível carregar os centros de custo. Feche e abra o perfil para tentar de novo."
          : "Ainda não há centros de custo cadastrados. Cadastre em Financeiro."}
        readOnly={readOnly}
        onChange={(costCenterIds) => onChange({ ...draft, scopes: { ...draft.scopes, costCenterIds } })}
      />

      <section aria-labelledby="previa-titulo" className="rounded-md bg-secondary/40 p-3">
        <h3 id="previa-titulo" className="text-sm font-semibold">O que esta pessoa vê</h3>
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Telas que o perfil abre">
          {preview.screens.map((screen) => (
            <li key={screen} className="rounded-full border border-border bg-background px-2 py-0.5 text-xs">{screen}</li>
          ))}
        </ul>
        {preview.notes.length > 0 ? (
          <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
            {preview.notes.map((note) => <li key={note}>{note}</li>)}
          </ul>
        ) : null}
      </section>

      <div className="flex flex-wrap gap-2">
        {!readOnly ? (
          <Button type="button" onClick={props.onSave} disabled={saving}>
            {saving ? "Salvando…" : "Salvar perfil"}
          </Button>
        ) : null}
        {draft.id ? (
          <Button type="button" variant="outline" onClick={props.onDuplicate}>
            <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Duplicar perfil
          </Button>
        ) : null}
        {draft.id && !readOnly ? (
          <Button type="button" variant="outline" onClick={() => setConfirmDelete(true)} disabled={deleting}>
            <Trash2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Excluir perfil
          </Button>
        ) : null}
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir o perfil "{draft.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Só dá para excluir um perfil que ninguém usa. A exclusão fica registrada no histórico.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmDelete(false);
                props.onDelete();
              }}
            >
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/** Perfil salvo antes com "só os próprios" numa área da empresa inteira: a área está fechada e quem administra escolhe o que vale. */
function ClosedAreas({ draft, onChange }: { draft: ProfileDraft; onChange: (draft: ProfileDraft) => void }) {
  const closed = closedByOwnOnly(toInput(draft).grants);
  if (closed.length === 0) return null;
  return (
    <section role="group" aria-label="Áreas que precisam da sua escolha" className="space-y-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
      <p className="font-medium">Este perfil tem "só os próprios" em áreas que são da empresa inteira.</p>
      <p className="text-muted-foreground">Por segurança, quem usa o perfil não vê essas áreas até você escolher. Ninguém ganhou acesso novo.</p>
      <ul className="space-y-3">
        {closed.map((resource) => (
          <li key={resource} className="space-y-2">
            <p className="font-medium">{RESOURCE_LABELS[resource]}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11 whitespace-normal" aria-label={`${RESOURCE_LABELS[resource]}: liberar a empresa inteira`} onClick={() => onChange(resolveClosedArea(draft, resource, "all"))}>
                Liberar a empresa inteira
              </Button>
              <Button type="button" variant="outline" className="min-h-11 whitespace-normal" aria-label={`${RESOURCE_LABELS[resource]}: tirar o acesso`} onClick={() => onChange(resolveClosedArea(draft, resource, "none"))}>
                Tirar o acesso
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Matriz área × ação. A partir de 640 px é a tabela; abaixo (F1-I3), um bloco por área com as
 * ações em coluna — a tabela de 7 colunas pedia rolagem lateral em 390 px. Os nomes acessíveis
 * das caixas são os mesmos nos dois formatos.
 */
function PermissionMatrix({ draft, readOnly, onChange }: {
  draft: ProfileDraft;
  readOnly: boolean;
  onChange: (draft: ProfileDraft) => void;
}) {
  const wide = useWideLayout();
  if (!wide) {
    return (
      <div className="space-y-2">
        <p className="text-sm font-semibold">O que o perfil pode fazer em cada área</p>
        <ul className="space-y-2">
          {MATRIX_RESOURCES.map((resource) => (
            <li key={resource}>
              <MatrixBlock resource={resource} draft={draft} readOnly={readOnly} onChange={onChange} />
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full min-w-[40rem] text-sm">
        <caption className="sr-only">O que o perfil pode fazer em cada área</caption>
        <thead className="bg-secondary/60 text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-2 text-left">Área</th>
            {MATRIX_ACTIONS.map((action) => (
              <th key={action} scope="col" className="px-2 py-2 text-center">{ACTION_LABELS[action]}</th>
            ))}
            <th scope="col" className="px-2 py-2 text-center">Só os próprios</th>
          </tr>
        </thead>
        <tbody>
          {MATRIX_RESOURCES.map((resource) => (
            <MatrixRow key={resource} resource={resource} draft={draft} readOnly={readOnly} onChange={onChange} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Uma área em tela estreita: `fieldset` com as ações em coluna e o rótulo visível ao lado da caixa. */
function MatrixBlock({ resource, draft, readOnly, onChange }: {
  resource: AccessResource;
  draft: ProfileDraft;
  readOnly: boolean;
  onChange: (draft: ProfileDraft) => void;
}) {
  const baseId = useId();
  const label = RESOURCE_LABELS[resource];
  const anyAction = MATRIX_ACTIONS.some((action) => hasAction(draft, resource, action));
  return (
    <fieldset className="rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        {MATRIX_ACTIONS.map((action: AccessAction) => (
          <div key={action} className="flex min-h-11 items-center gap-2">
            <Checkbox
              id={`${baseId}-${action}`}
              aria-label={`${label}: ${ACTION_LABELS[action]}`}
              checked={hasAction(draft, resource, action)}
              disabled={readOnly}
              onCheckedChange={(checked) => onChange(toggleAction(draft, resource, action, checked === true))}
            />
            <Label htmlFor={`${baseId}-${action}`} className="font-normal">{ACTION_LABELS[action]}</Label>
          </div>
        ))}
        {supportsOwnOnly(resource) ? <div className="col-span-2 flex min-h-11 items-center gap-2">
          <Checkbox
            id={`${baseId}-own`}
            aria-label={`${label}: só os próprios registros`}
            checked={isOwnOnly(draft, resource)}
            disabled={readOnly || !anyAction || draft.isOwnerPreset}
            onCheckedChange={(checked) => onChange(toggleOwnOnly(draft, resource, checked === true))}
          />
          <Label htmlFor={`${baseId}-own`} className="font-normal">Só os próprios registros</Label>
        </div> : null}
      </div>
    </fieldset>
  );
}

function MatrixRow({ resource, draft, readOnly, onChange }: {
  resource: AccessResource;
  draft: ProfileDraft;
  readOnly: boolean;
  onChange: (draft: ProfileDraft) => void;
}) {
  const label = RESOURCE_LABELS[resource];
  const anyAction = MATRIX_ACTIONS.some((action) => hasAction(draft, resource, action));
  return (
    <tr className="border-t border-border">
      <th scope="row" className="px-3 py-2 text-left font-normal">{label}</th>
      {MATRIX_ACTIONS.map((action: AccessAction) => (
        <td key={action} className="px-2 py-2 text-center">
          <label className="ux-caixa-alvo"><Checkbox
            aria-label={`${label}: ${ACTION_LABELS[action]}`}
            checked={hasAction(draft, resource, action)}
            disabled={readOnly}
            onCheckedChange={(checked) => onChange(toggleAction(draft, resource, action, checked === true))}
          /></label>
        </td>
      ))}
      <td className="px-2 py-2 text-center">
        {supportsOwnOnly(resource) ? <label className="ux-caixa-alvo"><Checkbox
          aria-label={`${label}: só os próprios registros`}
          checked={isOwnOnly(draft, resource)}
          disabled={readOnly || !anyAction || draft.isOwnerPreset}
          onCheckedChange={(checked) => onChange(toggleOwnOnly(draft, resource, checked === true))}
        /></label> : <span className="text-xs text-muted-foreground">Não se aplica</span>}
      </td>
    </tr>
  );
}

function ScopeEditor(props: {
  legend: string;
  allLabel: string;
  someLabel: string;
  itemLabel: string;
  value: string[] | "all";
  options: ReadonlyArray<{ id: string; name: string }>;
  emptyHint: string;
  readOnly: boolean;
  onChange: (value: string[] | "all") => void;
}) {
  const baseId = useId();
  const restricted = props.value !== "all";
  const selected = props.value === "all" ? [] : props.value;
  const noOptions = props.options.length === 0;
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-semibold">{props.legend}</legend>
      <RadioGroup
        value={restricted ? "some" : "all"}
        disabled={props.readOnly}
        onValueChange={(value) => {
          if (value === "all") props.onChange("all");
          else props.onChange(selected);
        }}
      >
        <div className="flex items-center gap-2">
          <RadioGroupItem id={`${baseId}-all`} value="all" />
          <Label htmlFor={`${baseId}-all`} className="font-normal">{props.allLabel}</Label>
        </div>
        <div className="flex items-center gap-2">
          <RadioGroupItem id={`${baseId}-some`} value="some" disabled={props.readOnly || (noOptions && !restricted)} />
          <Label htmlFor={`${baseId}-some`} className="font-normal">{props.someLabel}</Label>
        </div>
      </RadioGroup>
      {noOptions ? <p className="text-xs text-muted-foreground">{props.emptyHint}</p> : null}
      {restricted && !noOptions ? (
        <ul className="grid gap-1.5 pl-6 sm:grid-cols-2">
          {props.options.map((option) => (
            <li key={option.id} className="flex items-center gap-2">
              <Checkbox
                id={`${baseId}-${option.id}`}
                aria-label={`${props.itemLabel} ${option.name}`}
                checked={selected.includes(option.id)}
                disabled={props.readOnly}
                onCheckedChange={(checked) => {
                  const next = checked === true
                    ? [...new Set([...selected, option.id])]
                    : selected.filter((id) => id !== option.id);
                  props.onChange(next);
                }}
              />
              <span className="text-sm" aria-hidden="true">{option.name}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {restricted && selected.length === 0 && !noOptions ? (
        <p className="pl-6 text-xs text-muted-foreground">Marque pelo menos um item, ou escolha "{props.allLabel}".</p>
      ) : null}
    </fieldset>
  );
}

function MembersSection({ profiles, onNotice }: { profiles: AccessProfileDto[]; onNotice: (message: string) => void }) {
  const { tenant } = useTenant();
  // F1-FIX7 item 8 e PEND-331: só o dono dá os perfis Dono e Contador (o servidor já nega aos outros); a opção some.
  const { access } = useAccess();
  const assignableProfiles = profiles.filter((profile) => access?.isOwner === true || (profile.presetKey !== "dono" && profile.presetKey !== "contador"));
  const hidesAccountant = access?.isOwner !== true && profiles.some((profile) => profile.presetKey === "contador");
  const companyId = tenant?.company?.id ?? "";
  const queryClient = useQueryClient();
  const membersQuery = useQuery({ queryKey: ["access-profiles", companyId, "members"], queryFn: () => TeamApiClient.list() });
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [error, setError] = useState<ExplainedError | null>(null);

  const assign = useMutation({
    mutationFn: ({ userId, profileId }: { userId: string; profileId: string; name: string }) =>
      AccessProfilesApiClient.assignMember(userId, profileId),
    onSuccess: async (result, variables) => {
      setError(null);
      onNotice(`Perfil de ${variables.name} trocado para ${result.profileName}. Se era outro perfil, a pessoa vai precisar entrar de novo.`);
      await queryClient.invalidateQueries({ queryKey: ["access-profiles", companyId] });
      // Se a pessoa mudou o próprio perfil, o acesso dela também muda: o /me é lido de novo.
      await queryClient.invalidateQueries({ queryKey: ["auth", "me"] });
    },
    onError: (failure) => setError(explainAccessProfileError(failure)),
  });

  return (
    <section aria-labelledby="pessoas-titulo" className="space-y-3 rounded-xl border border-border bg-card p-4">
      <h2 id="pessoas-titulo" className="text-base font-semibold">Pessoas e perfis</h2>
      {hidesAccountant ? <p className="text-sm text-muted-foreground">Só um dono da empresa dá ou tira o perfil Contador.</p> : null}
      {error ? <ErrorBox error={error} /> : null}
      {membersQuery.isPending ? (
        <p className="text-sm text-muted-foreground">Carregando a equipe…</p>
      ) : membersQuery.isError ? (
        <div role="alert" className="text-sm">
          <p className="font-medium">Não foi possível carregar a equipe.</p>
          <p className="text-muted-foreground">Confira a internet e tente de novo.</p>
          <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => void membersQuery.refetch()}>
            Tentar de novo
          </Button>
        </div>
      ) : membersQuery.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ninguém na equipe ainda. Convide pessoas em Configurações › Equipe.</p>
      ) : (
        <ul className="divide-y divide-border">
          {membersQuery.data.map((member) => {
            const selectId = `perfil-membro-${member.id}`;
            const value = chosen[member.id] ?? "";
            return (
              <li key={member.id} className="flex flex-wrap items-end gap-3 py-3">
                <div className="min-w-[12rem] flex-1">
                  <p className="font-medium">{member.name}</p>
                  <p className="text-xs text-muted-foreground">{member.email}</p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={selectId}>{`Perfil de ${member.name}`}</Label>
                  <select
                    id={selectId}
                    className="block h-9 rounded-md border border-input bg-background px-2 text-sm"
                    value={value}
                    onChange={(event) => setChosen((current) => ({ ...current, [member.id]: event.target.value }))}
                  >
                    <option value="">Escolha um perfil</option>
                    {assignableProfiles.map((profile) => (
                      <option key={profile.id} value={profile.id}>{profile.name}</option>
                    ))}
                  </select>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!value || assign.isPending}
                  aria-label={`Aplicar perfil a ${member.name}`}
                  onClick={() => {
                    onNotice("");
                    assign.mutate({ userId: member.id, profileId: value, name: member.name });
                  }}
                >
                  Aplicar
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
