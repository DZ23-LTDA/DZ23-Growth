import { Loader2, Pencil } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays, type BusinessDay } from "@/hooks/useBusinessDay";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { FiscalCodeField } from "../../catalog/FiscalCodeField";
import { formatFiscalCode, normalizeFiscalCode } from "../../../../backend/shared/src/fiscal-codes";
import { cenqRangeForIpiCst } from "../../../../backend/shared/src/ipi-cenq";
import { FISCAL_MODEL_INFO } from "../../../../backend/shared/src/fiscal-document-models";
import { dayForSave } from "../day";
import { fiscalErrorInfo, type FiscalDocumentModel } from "../api";
import { dateBr } from "../format";
import { useFiscalModels } from "../hooks";
import { ppmToPercent } from "../reforma/format";

import type { OperationRule, OperationRuleSave } from "./api";
import { useInstallDefaultRules, useOperationRulesList, useSaveOperationRule } from "./hooks";
import { ProblemNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "./shared";
import { FIELD_ERROR } from "./text";

/** Modelos sem CFOP (serviço): a regra leva ISS e item da LC 116. */
const SERVICE_TYPES = new Set(["nfse", "nfse_nacional"]);

const PURPOSE_LABEL: Record<string, string> = { normal: "Normal", devolucao: "Devolução", complementar: "Complementar", ajuste: "Ajuste", remessa: "Remessa" };

const typeLabel = (documentType: string): string => FISCAL_MODEL_INFO[documentType as FiscalDocumentModel]?.label ?? documentType;

/** `18` ou `18,5` (até 4 casas) → partes por milhão inteiras, por texto (sem multiplicar ponto flutuante). */
function percentToPpm(text: string): number | null {
  const match = /^(\d{1,3})(?:[.,](\d{1,4}))?$/u.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 10_000 + Number((match[2] ?? "").padEnd(4, "0"));
}

const percentText = (ppm: number | null): string => (ppm === null ? "" : ppmToPercent(ppm).replace("%", ""));

/**
 * F4-I5 — regras por operação (natureza de operação → CFOP, CST/CSOSN, alíquotas, cClassTrib), com "quem validou" (o
 * contador). Os tipos de nota que o ramo usa vêm primeiro; os demais ficam recolhidos (nada some). Salvar grava uma
 * VERSÃO nova a partir de uma data, com a versão que a pessoa viu (o servidor recusa se outra pessoa mudou antes).
 */
export function OperationRulesSection() {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  // FUSO-TELAS: as regras valem pelo dia da EMPRESA. Sem o fuso, a consulta fica desligada e a tela avisa.
  const day = useBusinessDay();
  const rules = useOperationRulesList(day.today);
  const models = useFiscalModels();
  const install = useInstallDefaultRules();
  const [editing, setEditing] = useState<OperationRule | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [installProblem, setInstallProblem] = useState<string | null>(null);

  const groups = useMemo(() => {
    const byType = new Map<string, OperationRule[]>();
    for (const rule of rules.data ?? []) byType.set(rule.documentType, [...(byType.get(rule.documentType) ?? []), rule]);
    const primary = models.data ? new Set<string>(models.data.primary) : null;
    const entries = [...byType.entries()];
    return { main: entries.filter(([type]) => primary === null || primary.has(type)), other: entries.filter(([type]) => primary !== null && !primary.has(type)) };
  }, [rules.data, models.data]);

  const createDefaults = async () => {
    setNote(null);
    setInstallProblem(null);
    try {
      const result = await install.mutateAsync();
      setNote(result.created > 0
        ? `${result.created} regras padrão criadas. Elas nascem sem alíquota: peça ao contador para preencher e validar.`
        : "As regras padrão já existem. Nenhuma regra nova foi criada.");
    } catch (error) {
      setInstallProblem(fiscalErrorInfo(error).message);
    }
  };

  const empty = rules.data?.length === 0;

  return (
    <SettingsSection id="regras" title="Regras por operação" description="Cada operação (venda de mercadoria, prestação de serviço, devolução…) tem o CFOP, o CST e as alíquotas que valem. O contador confere e registra que validou.">
      <BusinessDayNotice day={day} />
      {day.state === "ready" && rules.isPending ? <SectionLoading title="Carregando as regras…" /> : null}
      {rules.isError ? <SectionProblem error={rules.error} onRetry={() => void rules.refetch()} /> : null}
      {empty ? <p className="text-sm">Nenhuma regra por operação ainda. As regras padrão cobrem as operações mais comuns e nascem sem alíquota, para o contador preencher.</p> : null}
      {groups.main.map(([type, items]) => <RuleList key={type} type={type} rules={items} canEdit={canEdit} onEdit={setEditing} />)}
      {groups.other.length > 0 ? (
        <details className="rounded-md border border-border p-3">
          <summary className="cursor-pointer text-sm font-medium">Outros tipos de nota</summary>
          <div className="mt-3 space-y-4">
            {groups.other.map(([type, items]) => <RuleList key={type} type={type} rules={items} canEdit={canEdit} onEdit={setEditing} />)}
          </div>
        </details>
      ) : null}
      {note ? <SuccessNote>{note}</SuccessNote> : null}
      {installProblem ? <ProblemNote>{installProblem}</ProblemNote> : null}
      {canEdit && rules.data ? (
        <Button type="button" variant="outline" disabled={install.isPending} aria-busy={install.isPending} onClick={() => void createDefaults()}>
          {install.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          {empty ? "Criar as regras padrão" : "Criar as regras padrão que faltam"}
        </Button>
      ) : null}
      {editing ? (
        <RuleDialog
          rule={editing}
          day={day}
          onClose={() => setEditing(null)}
          onSaved={(saved) => { setEditing(null); setNote(`Regra salva: ${saved.name} (versão ${saved.version}).`); }}
          onReload={() => { setEditing(null); void rules.refetch(); }}
        />
      ) : null}
    </SettingsSection>
  );
}

function RuleList({ type, rules, canEdit, onEdit }: { type: string; rules: OperationRule[]; canEdit: boolean; onEdit: (rule: OperationRule) => void }) {
  return (
    <ul aria-label={`Regras de ${typeLabel(type)}`} className="space-y-2">
      {rules.map((rule) => (
        <li key={rule.id} className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border p-3 text-sm">
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{rule.name}</p>
            <p className="text-muted-foreground">
              {typeLabel(rule.documentType)}
              {rule.purpose !== "normal" ? ` · ${PURPOSE_LABEL[rule.purpose] ?? rule.purpose}` : ""}
              {` · a partir de ${dateBr(rule.validFrom)} · versão ${rule.version}`}
            </p>
            <RuleCodes rule={rule} />
            {rule.validatedBy ? <p className="font-medium text-success">Validada por {rule.validatedBy}</p> : <p className="font-medium text-warning">Aguardando validação do contador</p>}
          </div>
          {canEdit ? (
            <Button type="button" size="sm" variant="outline" aria-label={`Editar a regra ${rule.name}`} onClick={() => onEdit(rule)}>
              <Pencil className="mr-1.5 size-4" aria-hidden="true" />
              Editar
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function RuleCodes({ rule }: { rule: OperationRule }) {
  const parts: string[] = [];
  if (rule.cfopInternal) parts.push(`CFOP ${rule.cfopInternal} (dentro do estado)`);
  if (rule.cfopInterstate) parts.push(`CFOP ${rule.cfopInterstate} (outro estado)`);
  if (rule.cfopExport) parts.push(`CFOP ${rule.cfopExport} (exterior)`);
  if (rule.icms.cst) parts.push(`CST ICMS ${rule.icms.cst}`);
  if (rule.icms.csosn) parts.push(`CSOSN ${rule.icms.csosn}`);
  if (rule.icms.ratePpm !== null) parts.push(`ICMS ${ppmToPercent(rule.icms.ratePpm)}`);
  if (rule.iss.lc116) parts.push(`LC 116 ${formatFiscalCode("lc116", rule.iss.lc116)}`);
  if (rule.iss.ratePpm !== null) parts.push(`ISS ${ppmToPercent(rule.iss.ratePpm)}`);
  // FIX-O13 (item 2): a retenção do ISS que a regra diz (vazio = o padrão do perfil fiscal).
  if (rule.iss.retained === true) parts.push("ISS retido pelo tomador");
  if (rule.iss.retained === false) parts.push("ISS não retido");
  if (rule.ibsCbs.cclasstrib) parts.push(`cClassTrib ${rule.ibsCbs.cclasstrib}`);
  if (parts.length === 0) return <p className="text-muted-foreground">Nenhum código preenchido ainda.</p>;
  return <p>{parts.join(" · ")}</p>;
}

interface RuleForm {
  cfopInternal: string;
  cfopInterstate: string;
  cfopExport: string;
  icmsCst: string;
  icmsCsosn: string;
  icmsRate: string;
  cBenef: string;
  ipiCst: string;
  ipiCEnq: string;
  pisCofinsCst: string;
  cclasstrib: string;
  lc116: string;
  municipalTaxCode: string;
  issRate: string;
  /** FIX-O13 (item 2): ISS retido pelo tomador — `padrao` = vazio (vale o padrão do perfil fiscal). */
  issRetained: "padrao" | "sim" | "nao";
  validatedBy: string;
  validFrom: string;
}

type RuleErrors = Partial<Record<keyof RuleForm, string>>;

const text = (value: string | null): string => value ?? "";
const orNull = (value: string): string | null => (value.trim() === "" ? null : value.trim());

function formOf(rule: OperationRule, today: string): RuleForm {
  return {
    cfopInternal: text(rule.cfopInternal), cfopInterstate: text(rule.cfopInterstate), cfopExport: text(rule.cfopExport),
    icmsCst: text(rule.icms.cst), icmsCsosn: text(rule.icms.csosn), icmsRate: percentText(rule.icms.ratePpm), cBenef: text(rule.icms.cBenef),
    ipiCst: text(rule.ipi.cst), ipiCEnq: text(rule.ipi.cEnq ?? null),
    pisCofinsCst: text(rule.pisCofins.cst), cclasstrib: text(rule.ibsCbs.cclasstrib),
    lc116: formatFiscalCode("lc116", text(rule.iss.lc116)), municipalTaxCode: text(rule.iss.municipalTaxCode), issRate: percentText(rule.iss.ratePpm),
    issRetained: rule.iss.retained === true ? "sim" : rule.iss.retained === false ? "nao" : "padrao",
    validatedBy: text(rule.validatedBy), validFrom: today,
  };
}

/** Confere o formato do que a pessoa digitou (o servidor confere as regras fiscais) e monta a regra inteira. */
function buildSave(rule: OperationRule, form: RuleForm): { errors: RuleErrors } | { body: OperationRuleSave } {
  const errors: RuleErrors = {};
  const service = SERVICE_TYPES.has(rule.documentType);
  if (!service) {
    for (const key of ["cfopInternal", "cfopInterstate", "cfopExport"] as const) {
      if (form[key].trim() !== "" && !/^\d{4}$/u.test(form[key].trim())) errors[key] = "O CFOP tem 4 dígitos.";
    }
  }
  const icmsRate = form.icmsRate.trim() === "" ? null : percentToPpm(form.icmsRate);
  const issRate = form.issRate.trim() === "" ? null : percentToPpm(form.issRate);
  if (!service && form.icmsRate.trim() !== "" && icmsRate === null) errors.icmsRate = "Use um valor como 18 ou 18,5 (até 4 casas).";
  if (service && form.issRate.trim() !== "" && issRate === null) errors.issRate = "Use um valor como 18 ou 18,5 (até 4 casas).";
  if (!service && form.ipiCst.trim() !== "" && !/^\d{2}$/u.test(form.ipiCst.trim())) errors.ipiCst = "O CST do IPI tem 2 dígitos.";
  if (!service && form.ipiCEnq.trim() !== "" && !/^\d{3}$/u.test(form.ipiCEnq.trim())) errors.ipiCEnq = "O código de enquadramento tem 3 dígitos.";
  if (form.cclasstrib.trim() !== "" && !/^\d{6}$/u.test(form.cclasstrib.trim())) errors.cclasstrib = "O cClassTrib tem 6 dígitos.";
  const lc116 = normalizeFiscalCode("lc116", form.lc116);
  if (service && form.lc116.trim() !== "" && lc116 === null) errors.lc116 = "Use o item da lista de serviços no formato 01.07.";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(form.validFrom)) errors.validFrom = "Informe a data em que a versão passa a valer.";
  if (Object.keys(errors).length > 0) return { errors };
  return {
    body: {
      ruleId: rule.id,
      expectedVersion: rule.version,
      name: rule.name,
      documentType: rule.documentType,
      purpose: rule.purpose,
      cfopInternal: service ? rule.cfopInternal : orNull(form.cfopInternal),
      cfopInterstate: service ? rule.cfopInterstate : orNull(form.cfopInterstate),
      cfopExport: service ? rule.cfopExport : orNull(form.cfopExport),
      icms: service ? rule.icms : { ...rule.icms, cst: orNull(form.icmsCst), csosn: orNull(form.icmsCsosn), ratePpm: icmsRate, cBenef: orNull(form.cBenef) },
      // O servidor confere o cEnq contra o CST e a tabela oficial; aqui só vai o que foi digitado (vazio sai da versão nova).
      ipi: service ? rule.ipi : { cst: orNull(form.ipiCst), useTipi: rule.ipi.useTipi, ...(orNull(form.ipiCEnq) === null ? {} : { cEnq: form.ipiCEnq.trim() }) },
      pisCofins: { cst: orNull(form.pisCofinsCst) },
      iss: service
        ? { ...rule.iss, lc116, municipalTaxCode: orNull(form.municipalTaxCode), ratePpm: issRate, retained: form.issRetained === "padrao" ? null : form.issRetained === "sim" }
        : rule.iss,
      ibsCbs: { ...rule.ibsCbs, cclasstrib: orNull(form.cclasstrib) },
      validFrom: form.validFrom,
      validTo: null,
      validatedBy: orNull(form.validatedBy),
    },
  };
}

/** Ajuda do campo do cEnq: o que acontece sem ele e a faixa que o CST do IPI pede (a regra O06-10 do MOC; o servidor é quem decide). */
function cenqHint(cst: string): string {
  const base = "Sem esse código, a NF-e com IPI é recusada.";
  const range = cenqRangeForIpiCst(cst.trim());
  return range
    ? `${base} Para o CST ${cst.trim()} do IPI, o código vai de ${range.from} a ${range.to} (${range.group}).`
    : `${base} Busque pelo código ou pela descrição na tabela oficial; são 3 dígitos (ex.: 999).`;
}

/**
 * `FISCAL_OPERATION_RULE_INVALID` que fala do IPI: o servidor devolve só o motivo (sem nome de campo), então o assunto do texto
 * diz qual campo apontar. Outros motivos seguem no aviso geral.
 */
function ipiFieldOf(error: unknown): { key: "ipiCst" | "ipiCEnq"; message: string } | null {
  if (!(error instanceof ApiError) || error.details?.serverCode !== "FISCAL_OPERATION_RULE_INVALID") return null;
  const detail = typeof error.details.detail === "string" ? error.details.detail : error.message;
  const message = error.message.trim() || detail;
  if (/cEnq|enquadramento/iu.test(detail)) return { key: "ipiCEnq", message };
  if (/^CST do IPI/u.test(detail)) return { key: "ipiCst", message };
  return null;
}

interface DialogProps {
  rule: OperationRule;
  day: BusinessDay;
  onClose: () => void;
  onSaved: (rule: OperationRule) => void;
  onReload: () => void;
}

function RuleDialog({ rule, day, onClose, onSaved, onReload }: DialogProps) {
  const save = useSaveOperationRule();
  const [keeper] = useState(() => createIdempotencyKeeper("regra-operacao"));
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [form, setForm] = useState<RuleForm>(() => formOf(rule, day.today));
  // A nova versão começa "hoje": o campo acompanha a virada do dia enquanto a pessoa não muda a data.
  useSeedDays(day, setForm, ["validFrom"]);
  const [errors, setErrors] = useState<RuleErrors>({});
  const [problem, setProblem] = useState<{ message: string; conflict: boolean; nonce: number } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [focusError, setFocusError] = useState(0);
  const service = SERVICE_TYPES.has(rule.documentType);
  const patch = (next: Partial<RuleForm>) => setForm((current) => ({ ...current, ...next }));
  const title = `Editar a regra ${rule.name}`;

  const textField = (key: keyof RuleForm, label: string, extra: { hint?: string; max?: number; inputMode?: "numeric" | "decimal" } = {}) => {
    const error = errors[key];
    return (
      <div className="space-y-1">
        <Field label={label}>
          <Input value={form[key]} maxLength={extra.max} inputMode={extra.inputMode} autoComplete="off" onChange={(event) => patch({ [key]: event.target.value })} aria-invalid={error ? true : undefined} aria-describedby={error ? `regra-${key}-erro` : undefined} />
        </Field>
        {error ? <p id={`regra-${key}-erro`} className={FIELD_ERROR}>{error}</p> : extra.hint ? <p className="text-xs text-muted-foreground">{extra.hint}</p> : null}
      </div>
    );
  };

  // Erro do servidor que aponta um campo: o foco vai para ele (depois de a tela marcar o campo).
  useEffect(() => {
    if (focusError > 0) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusError]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const built = buildSave(rule, { ...form, validFrom: dayForSave(form.validFrom, day) });
    if ("errors" in built) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    setProblem(null);
    busyRef.current = true;
    try {
      const saved = await save.mutateAsync({ data: built.body, idempotencyKey: keeper.keyFor(JSON.stringify(built.body)) });
      keeper.reset();
      onSaved(saved);
    } catch (error) {
      nonceRef.current += 1;
      const ipiField = ipiFieldOf(error);
      if (ipiField) {
        setErrors({ [ipiField.key]: ipiField.message });
        setFocusError(nonceRef.current);
        return;
      }
      const conflict = (error as { httpStatus?: number } | null)?.httpStatus === 409;
      setProblem({ message: fiscalErrorInfo(error).message, conflict, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Salvar cria uma versão nova a partir da data escolhida; a anterior fica no histórico. Alíquotas em %, como 18 ou 18,5.</DialogDescription>
        </DialogHeader>
        <form ref={formRef} onSubmit={(event) => void submit(event)} noValidate aria-label={title} className="space-y-4">
          {service ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {textField("lc116", "Item da LC 116", { max: 5, inputMode: "decimal", hint: "Como no cadastro do serviço: 01.07." })}
              {textField("municipalTaxCode", "Código tributário do município", { max: 20 })}
              {textField("issRate", "Alíquota de ISS (%)", { inputMode: "decimal" })}
              {/* F4-J2: a nota de serviço também leva o PIS/COFINS (o servidor recusa sem o CST); antes, só a regra de produto tinha o campo. */}
              {textField("pisCofinsCst", "CST de PIS/COFINS", { max: 2 })}
              {/* FIX-O13 (item 2): o servidor já aceita a retenção (iss.retained) e calcula o líquido; a tela não calcula nada. */}
              <div className="space-y-1">
                <Field label="ISS retido pelo tomador">
                  <NativeSelect value={form.issRetained} onChange={(event) => patch({ issRetained: event.target.value as RuleForm["issRetained"] })}>
                    <option value="padrao">Padrão do perfil fiscal</option>
                    <option value="sim">Sim, o tomador retém</option>
                    <option value="nao">Não</option>
                  </NativeSelect>
                </Field>
                <p className="text-xs text-muted-foreground">Com retenção, o título a receber sai pelo valor líquido e o ISS fica registrado como retido.</p>
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-3">
                {textField("cfopInternal", "CFOP dentro do estado", { max: 4, inputMode: "numeric" })}
                {textField("cfopInterstate", "CFOP para outro estado", { max: 4, inputMode: "numeric" })}
                {textField("cfopExport", "CFOP para o exterior", { max: 4, inputMode: "numeric" })}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {textField("icmsCst", "CST do ICMS", { max: 3 })}
                {textField("icmsCsosn", "CSOSN (Simples Nacional)", { max: 3 })}
                {textField("icmsRate", "Alíquota de ICMS (%)", { inputMode: "decimal" })}
                {textField("cBenef", "Código do benefício fiscal (cBenef)", { max: 10 })}
                {textField("pisCofinsCst", "CST de PIS/COFINS", { max: 2 })}
                {textField("ipiCst", "CST do IPI", { max: 2, inputMode: "numeric", hint: "2 dígitos. Deixe em branco se a operação não tem IPI." })}
              </div>
              {form.ipiCst.trim() !== "" || form.ipiCEnq.trim() !== "" ? (
                <FiscalCodeField
                  type="cenq"
                  label="Código de enquadramento do IPI"
                  value={form.ipiCEnq}
                  onChange={(value) => patch({ ipiCEnq: value })}
                  error={errors.ipiCEnq}
                  hint={cenqHint(form.ipiCst)}
                />
              ) : null}
            </>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {textField("cclasstrib", "cClassTrib (IBS/CBS)", { max: 6, inputMode: "numeric", hint: "6 dígitos." })}
            {textField("validatedBy", "Quem validou (contador)", { max: 200, hint: "Nome e registro do contador que conferiu esta regra." })}
            <div className="space-y-1">
              <Field label="A partir de">
                <Input type="date" value={form.validFrom} onChange={(event) => patch({ validFrom: event.target.value })} aria-invalid={errors.validFrom ? true : undefined} aria-describedby={errors.validFrom ? "regra-validFrom-erro" : undefined} />
              </Field>
              {errors.validFrom ? <p id="regra-validFrom-erro" className={FIELD_ERROR}>{errors.validFrom}</p> : null}
            </div>
          </div>
          {problem ? (
            <ProblemNote focusKey={problem.nonce}>
              <p>{problem.message}</p>
              {problem.conflict ? <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onReload}>Fechar e atualizar a lista</Button> : null}
            </ProblemNote>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
            <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
              {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Salvar nova versão
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
