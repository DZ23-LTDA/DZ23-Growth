import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { EDITABLE_STATUSES, serviceOrderErrorInfo, type ServiceOrderDetail } from "./api";
import { useAnswerChecklist, useChecklistTemplates } from "./hooks";
import { ErrorNote } from "./ErrorNote";

type Answers = Record<string, boolean | string>;

const valueText = (value: boolean | string): string => (value === true ? "Sim" : value === false ? "Não" : value);

/**
 * F5-E5 — checklist da OS: o modelo da empresa (sim/não, texto, número) respondido na entrada do equipamento. As respostas já dadas
 * aparecem sempre; escolher o modelo e responder só até a execução. A versão da OS vai junto (`expectedVersion`).
 */
export function ChecklistPanel({ order }: { order: ServiceOrderDetail }) {
  const { can } = useAccess();
  const editable = can("service_orders", "edit") && EDITABLE_STATUSES.includes(order.status);
  const templates = useChecklistTemplates(editable);
  const answer = useAnswerChecklist(order.id);
  const [templateId, setTemplateId] = useState("");
  const [answers, setAnswers] = useState<Answers>({});
  const [failure, setFailure] = useState<string | null>(null);

  const template = (templates.data ?? []).find((item) => item.id === templateId);
  const filled = Object.entries(answers).filter(([, value]) => value !== "");

  const save = async () => {
    if (!template || answer.isPending) return;
    setFailure(null);
    const ordered = template.items.filter((item) => answers[item.key] !== undefined && answers[item.key] !== "").map((item) => ({ itemKey: item.key, value: answers[item.key]! }));
    try {
      await answer.mutateAsync({ templateId: template.id, answers: ordered, expectedVersion: order.version });
      setAnswers({});
      setTemplateId("");
    } catch (error) {
      setFailure(serviceOrderErrorInfo(error, "Não foi possível salvar o checklist. Tente de novo.").message);
    }
  };

  return (
    <section aria-labelledby="os-checklist" className="space-y-3 rounded-lg border border-border p-4">
      <h2 id="os-checklist" className="text-base font-semibold">Checklist</h2>
      {order.checklist.length > 0 ? (
        <ul aria-label="Respostas do checklist" className="space-y-1 text-sm">
          {order.checklist.map((item) => (
            <li key={`${item.templateId}-${item.itemKey}`} className="flex flex-wrap justify-between gap-2">
              <span>{item.label}</span>
              <span className="font-medium">{valueText(item.value)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {!editable && order.checklist.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum checklist foi respondido nesta OS.</p> : null}

      {editable ? (
        templates.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">Carregando os modelos de checklist…</p>
        ) : templates.isError ? (
          <p className="text-sm text-danger">Não foi possível carregar os modelos de checklist. Tente de novo em instantes.</p>
        ) : templates.isSuccess && templates.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum modelo de checklist cadastrado. Quem administra a empresa cria o modelo em Configurações.</p>
        ) : (
          <div className="space-y-3">
            <Field label="Modelo de checklist" id="os-checklist-modelo">
              <select id="os-checklist-modelo" className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm" value={templateId} onChange={(event) => { setTemplateId(event.target.value); setAnswers({}); }}>
                <option value="">Escolha um modelo</option>
                {(templates.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            {template ? (
              <div className="space-y-3">
                {template.items.map((item) =>
                  item.type === "sim_nao" ? (
                    <fieldset key={item.key} className="space-y-1">
                      <legend className="text-sm font-medium">{item.label}</legend>
                      <div className="flex gap-4">
                        {([["Sim", true], ["Não", false]] as const).map(([label, value]) => (
                          <label key={label} className="flex min-h-9 items-center gap-2 text-sm">
                            <input type="radio" name={`check-${item.key}`} className="size-5 accent-primary" checked={answers[item.key] === value} onChange={() => setAnswers((current) => ({ ...current, [item.key]: value }))} />
                            {label}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ) : (
                    <Field key={item.key} label={item.label}>
                      <Input inputMode={item.type === "numero" ? "decimal" : "text"} maxLength={1000} value={typeof answers[item.key] === "string" ? (answers[item.key] as string) : ""} onChange={(event) => setAnswers((current) => ({ ...current, [item.key]: event.target.value }))} />
                    </Field>
                  ),
                )}
                {failure ? <ErrorNote>{failure}</ErrorNote> : null}
                <Button type="button" disabled={filled.length === 0 || answer.isPending} aria-busy={answer.isPending} onClick={() => void save()}>Salvar checklist</Button>
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </section>
  );
}
