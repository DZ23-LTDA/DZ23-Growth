import { Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { ChangedMeanwhile } from "@/components/ds/ChangedMeanwhile";
import { Field } from "@/components/ds/Field";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { errorMessage, isChangedMeanwhile, type ApprovalPolicies, type ApprovalPolicy } from "./api";
import { MAX_APPROVALS, MAX_RANGES, checkRanges, followMax, newRowKey, rowsFromPolicies, sameRanges, type RangeRow } from "./approval-ranges";
import { InlineError, NativeSelect, ReadOnlyNote } from "./fields";
import { useApprovalPolicies, useFinanceSettingsCompanyId, useReloadApprovalPolicies, useSaveApprovalPolicies } from "./hooks";

const brl = (cents: number): string => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);

/** Configurações › Alçadas: quantas aprovações o pagamento em lote exige em cada faixa de valor. Faixas sem buraco nem sobreposição. */
export function ApprovalPoliciesEditor() {
  // Trocou de empresa: o que se digitou para uma nunca vai para a outra.
  return <ApprovalPoliciesForm key={useFinanceSettingsCompanyId()} />;
}

const summaryOf = (policies: readonly ApprovalPolicy[]): string => policies
  .map((p) => `${p.maxCents === null ? `acima de ${brl(p.minCents - 1)}` : `${brl(p.minCents)} a ${brl(p.maxCents)}`} → ${p.requiredApprovals}`).join(" · ");

function ApprovalPoliciesForm() {
  const { can } = useAccess();
  const canEdit = can("finance_setup", "edit");
  const query = useApprovalPolicies();
  const save = useSaveApprovalPolicies();
  const [rows, setRows] = useState<RangeRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const saved: ApprovalPolicies | undefined = query.data;
  /** FIX-REV-E: as faixas que a pessoa viu por último; a versão delas vai ao salvar. */
  const [base, setBase] = useState<ApprovalPolicies | null>(null);
  const [touched, setTouched] = useState(false);
  const [changed, setChanged] = useState(false);
  const reload = useReloadApprovalPolicies();

  const adopt = (policies: ApprovalPolicies) => {
    setBase(policies);
    setRows(rowsFromPolicies(policies.policies));
    setTouched(false);
    setChanged(false);
    setError(null);
  };
  // A tela só acompanha uma releitura enquanto ninguém mexeu: depois disso, o que se digitou não some.
  useEffect(() => {
    if (!saved || touched) return;
    setBase(saved);
    setRows(rowsFromPolicies(saved.policies));
  }, [saved, touched]);
  const edit = (update: (rows: RangeRow[]) => RangeRow[]) => {
    setTouched(true);
    setRows(update);
  };

  const check = useMemo(() => checkRanges(rows), [rows]);
  const unchanged = Boolean(base && check.policies && !base.isDefault && sameRanges(base.policies, check.policies));
  const patchRow = (key: string, change: Partial<RangeRow>) => edit((current) => current.map((r) => (r.key === key ? { ...r, ...change } : r)));

  const addRow = () => edit((current) => {
    if (current.length >= MAX_RANGES) return current;
    const last = current[current.length - 1];
    const updated = last && last.noCeiling ? current.map((r) => (r === last ? { ...r, noCeiling: false, maxText: "" } : r)) : current;
    return [...updated, { key: newRowKey(), minText: "", maxText: "", noCeiling: true, minAuto: true, approvals: Math.min(MAX_APPROVALS, (last?.approvals ?? 1) + 1) }];
  });

  const submit = async () => {
    if (!check.policies) return;
    setError(null);
    setChanged(false);
    try {
      adopt(await save.mutateAsync({ policies: check.policies, ...(base?.version ? { version: base.version } : {}) }));
      toast.success("Alçadas salvas.");
    } catch (e) {
      const message = errorMessage(e);
      if (isChangedMeanwhile(e)) {
        try {
          setBase(await reload());
          setChanged(true);
        } catch {
          setError(`${message} Não foi possível carregar os valores atuais agora; o que você digitou continua aqui.`);
          return;
        }
      }
      setError(message);
    }
  };

  return (
    <div className="space-y-4">
      {!canEdit ? <ReadOnlyNote /> : null}
      <ScreenBody query={query} isEmpty={() => false} empty={{ title: "Sem alçadas" }} loadingTitle="Carregando as alçadas…">
        <p className="text-sm text-muted-foreground">
          Alçada é quantas pessoas precisam aprovar um pagamento em lote, conforme o valor total do lote. Quem monta ou muda o lote não pode aprová-lo. Mudar a alçada vale para os próximos lotes.
        </p>
        {saved?.isDefault ? (
          <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
            Você ainda usa a regra padrão do DZ23: até {brl(500_000)}, uma aprovação; acima disso, duas. Ajuste as faixas e salve para criar a sua.
          </p>
        ) : null}
        <form className="space-y-4" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <ol className="space-y-3">
            {rows.map((row, index) => {
              const errors = check.rows.get(row.key);
              const errorId = `${row.key}-erro`;
              return (
                <li key={row.key} aria-label={`Faixa ${index + 1}`} className="space-y-3 rounded-lg border border-border bg-card p-4">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-sm font-semibold">Faixa {index + 1}</p>
                    {canEdit ? (
                      <Button type="button" size="sm" variant="outline" disabled={rows.length === 1} aria-label={`Tirar a faixa ${index + 1}`} onClick={() => edit((c) => c.filter((r) => r.key !== row.key))}>
                        <Trash2 className="size-4" aria-hidden="true" /> Tirar
                      </Button>
                    ) : null}
                  </div>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label={`De (R$) — faixa ${index + 1}`}>
                      <Input inputMode="decimal" value={row.minText} disabled={!canEdit} aria-invalid={Boolean(errors)} aria-describedby={errors ? errorId : undefined} onChange={(e) => patchRow(row.key, { minText: e.target.value, minAuto: false })} />
                    </Field>
                    <Field label={`Até (R$) — faixa ${index + 1}`}>
                      <Input
                        inputMode="decimal"
                        value={row.noCeiling ? "" : row.maxText}
                        placeholder={row.noCeiling ? "Sem teto" : ""}
                        disabled={!canEdit || row.noCeiling}
                        aria-invalid={Boolean(errors)}
                        aria-describedby={errors ? errorId : undefined}
                        onChange={(e) => edit((c) => followMax(c, index, e.target.value))}
                      />
                    </Field>
                    <Field label={`Aprovações — faixa ${index + 1}`}>
                      <NativeSelect value={String(row.approvals)} disabled={!canEdit} onChange={(e) => patchRow(row.key, { approvals: Number(e.target.value) })}>
                        {Array.from({ length: MAX_APPROVALS }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n === 1 ? "1 aprovação" : `${n} aprovações`}</option>)}
                      </NativeSelect>
                    </Field>
                  </div>
                  <label className="flex min-h-9 items-center gap-2 text-sm">
                    <input type="checkbox" className="size-4" disabled={!canEdit} checked={row.noCeiling} onChange={(e) => patchRow(row.key, { noCeiling: e.target.checked })} />
                    Sem teto (vale para qualquer valor acima)
                  </label>
                  {errors ? <ul id={errorId} className="space-y-1">{errors.map((m) => <li key={m}><InlineError>{m}</InlineError></li>)}</ul> : null}
                </li>
              );
            })}
          </ol>
          {canEdit ? (
            <Button type="button" variant="outline" onClick={addRow} disabled={rows.length >= MAX_RANGES}>
              <Plus className="size-4" aria-hidden="true" /> Adicionar faixa
            </Button>
          ) : null}
          {check.general.map((m) => <InlineError key={m}>{m}</InlineError>)}
          {error && changed && base ? (
            <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">
              <p>{error}</p>
              <ChangedMeanwhile
                rows={check.policies && !sameRanges(base.policies, check.policies) ? [{ label: "Faixas", now: summaryOf(base.policies), typed: summaryOf(check.policies) }] : []}
                busy={save.isPending}
                onKeepCurrent={() => adopt(base)}
              />
            </div>
          ) : <InlineError>{error}</InlineError>}
          {canEdit ? <Button type="submit" disabled={!check.policies || unchanged || save.isPending}>{save.isPending ? "Salvando…" : "Salvar alçadas"}</Button> : null}
          {check.policies ? (
            <p className="text-xs text-muted-foreground">
              Resumo: {summaryOf(check.policies)}.
            </p>
          ) : null}
        </form>
      </ScreenBody>
    </div>
  );
}
