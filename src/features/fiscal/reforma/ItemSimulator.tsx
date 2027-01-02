import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { parseMoneyCents, parseQuantity } from "@/features/sales/sales-form.schema";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays } from "@/hooks/useBusinessDay";

import { normalizeFiscalCode } from "../../../../backend/shared/src/fiscal-codes";
import { dayForSave } from "../day";
import { fiscalErrorInfo } from "../api";
import { FiscalEnvironmentSeal } from "../FiscalStatusBadge";
import { brl, dateBr } from "../format";
import { useFiscalEstablishments } from "../hooks";
import { FISCAL_SETUP_PATH } from "../paths";
import {
  PENDING_SOURCE_GAP,
  REFORM_TAX_KINDS,
  REFORM_TAX_LABELS,
  SIMULATED_MODEL,
  isReformTaxKind,
  reformaErrorInfo,
  type ReformaItemKind,
  type ReformaOperationRule,
  type ReformaPreview,
  type ReformaRecipientKind,
  type ReformaRuleSource,
  type ReformaSimulationInput,
  type ReformaTaxLine,
  type ReformTaxKind,
} from "./api";
import { ppmToPercent } from "./format";
import { useOperationRules, useReformaSimulation } from "./hooks";

const UFS = ["AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT", "PA", "PB", "PE", "PI", "PR", "RJ", "RN", "RO", "RR", "RS", "SC", "SE", "SP", "TO"] as const;

/** Origem da mercadoria (tabela do MOC), só para o produto. */
const ORIGINS: ReadonlyArray<readonly [string, string]> = [
  ["0", "0 — Nacional"],
  ["1", "1 — Estrangeira, importação direta"],
  ["2", "2 — Estrangeira, adquirida no mercado interno"],
  ["3", "3 — Nacional, conteúdo importado de 40% a 70%"],
  ["4", "4 — Nacional, processo produtivo básico"],
  ["5", "5 — Nacional, conteúdo importado até 40%"],
  ["6", "6 — Estrangeira, importação direta sem similar nacional"],
  ["7", "7 — Estrangeira, mercado interno sem similar nacional"],
  ["8", "8 — Nacional, conteúdo importado acima de 70%"],
];

const RECIPIENT_KINDS: ReadonlyArray<readonly [ReformaRecipientKind, string]> = [
  ["pj", "Empresa"],
  ["pf", "Pessoa física"],
  ["exterior", "Exterior"],
];

const ICMS_TAXPAYERS: ReadonlyArray<readonly ["1" | "2" | "9", string]> = [
  ["1", "Contribuinte"],
  ["2", "Isento de inscrição"],
  ["9", "Não contribuinte"],
];

interface FormValues {
  kind: ReformaItemKind;
  establishmentId: string;
  ruleId: string;
  factDate: string;
  description: string;
  ncm: string;
  origin: string;
  nbs: string;
  lc116: string;
  cclasstrib: string;
  quantity: string;
  unitPrice: string;
  recipientKind: ReformaRecipientKind;
  uf: string;
  cityIbge: string;
  icmsTaxpayer: "1" | "2" | "9";
  finalConsumer: boolean;
  /** O item é o fato gerador do Imposto Seletivo (só mercadoria; a nota real deriva do CFOP de produção própria). */
  selectiveTrigger: boolean;
}

function initialValues(today: string): FormValues {
  return {
    kind: "produto", establishmentId: "", ruleId: "", factDate: today, description: "", ncm: "", origin: "0", nbs: "", lc116: "", cclasstrib: "",
    quantity: "1", unitPrice: "", recipientKind: "pj", uf: "", cityIbge: "", icmsTaxpayer: "1", finalConsumer: false, selectiveTrigger: false,
  };
}

type Errors = Partial<Record<"establishment" | "rule" | "factDate" | "description" | "ncm" | "nbs" | "lc116" | "cclasstrib" | "quantity" | "unitPrice" | "uf" | "cityIbge", string>>;

const emptyToNull = (value: string): string | null => (value.trim() === "" ? null : value.trim());

/** Confere o que a pessoa digitou (formato, não imposto) e monta o corpo; o servidor decide o resto. */
function buildInput(values: FormValues, ids: { establishmentId: string; ruleId: string }): { errors: Errors } | { input: ReformaSimulationInput } {
  const errors: Errors = {};
  if (!ids.establishmentId) errors.establishment = "Escolha o estabelecimento.";
  if (!ids.ruleId) errors.rule = "Escolha a regra de operação.";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(values.factDate)) errors.factDate = "Informe a data do fato gerador.";
  if (values.description.trim() === "") errors.description = "Descreva o item.";
  const product = values.kind === "produto";
  const ncm = emptyToNull(values.ncm);
  const nbs = emptyToNull(values.nbs);
  const lc116 = normalizeFiscalCode("lc116", values.lc116);
  const cclasstrib = emptyToNull(values.cclasstrib);
  if (product && ncm !== null && !/^\d{8}$/u.test(ncm)) errors.ncm = "Use os 8 dígitos do NCM.";
  if (!product && nbs !== null && !/^\d{9}$/u.test(nbs)) errors.nbs = "Use os 9 dígitos do NBS.";
  if (!product && values.lc116.trim() !== "" && lc116 === null) errors.lc116 = "Use o item da lista de serviços no formato 01.07.";
  if (cclasstrib !== null && !/^\d{6}$/u.test(cclasstrib)) errors.cclasstrib = "Use os 6 dígitos do cClassTrib.";
  const quantity = parseQuantity(values.quantity);
  if (quantity === null) errors.quantity = "Informe a quantidade (maior que zero, até 4 casas).";
  const unitCents = parseMoneyCents(values.unitPrice);
  if (unitCents === null) errors.unitPrice = "Valor inválido. Use o formato 1.234,56.";
  else if (unitCents === 0) errors.unitPrice = "Informe o valor unitário.";
  const exterior = values.recipientKind === "exterior";
  if (!exterior && values.uf === "") errors.uf = "Escolha a UF do destinatário.";
  const cityIbge = emptyToNull(values.cityIbge);
  if (cityIbge !== null && !/^\d{7}$/u.test(cityIbge)) errors.cityIbge = "Use os 7 dígitos do município (IBGE).";
  if (Object.keys(errors).length > 0 || quantity === null || unitCents === null) return { errors };
  return {
    input: {
      establishmentId: ids.establishmentId,
      type: SIMULATED_MODEL[values.kind],
      factDate: values.factDate,
      draft: {
        operationRuleId: ids.ruleId,
        recipient: { kind: values.recipientKind, uf: exterior ? "EX" : values.uf, cityIbge, icmsTaxpayer: values.icmsTaxpayer, finalConsumer: values.finalConsumer },
        items: [{
          itemId: "item-1",
          description: values.description.trim(),
          ncm: product ? ncm : null,
          cest: null,
          origin: product ? Number(values.origin) : null,
          nbs: product ? null : nbs,
          lc116: product ? null : lc116,
          cclasstrib,
          indOp: null,
          quantity,
          unitCents,
          discountCents: 0,
          selectiveTaxTrigger: product && values.selectiveTrigger,
        }],
      },
    },
  };
}

function rulesFor(rules: readonly ReformaOperationRule[], kind: ReformaItemKind): ReformaOperationRule[] {
  return rules.filter((rule) => rule.purpose === "normal" && (kind === "produto" ? rule.documentType === "nfe" : rule.documentType === "nfse" || rule.documentType === "nfse_nacional"));
}

interface AriaProps {
  "aria-invalid"?: true;
  "aria-describedby"?: string;
}

/** Rótulo + controle + dica ou erro ligados ao controle (leitor de tela). */
function FieldBox({ label, error, hint, children }: { label: string; error?: string | undefined; hint?: string; children: (aria: AriaProps) => ReactNode }) {
  const id = useId();
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  const aria: AriaProps = { ...(error ? { "aria-invalid": true as const } : {}), ...(describedBy ? { "aria-describedby": describedBy } : {}) };
  return (
    <div className="space-y-1">
      <Field label={label}>{children(aria)}</Field>
      {hint && !error ? <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p> : null}
      {error ? <p id={`${id}-error`} className="text-xs text-danger">{error}</p> : null}
    </div>
  );
}

const BADGE = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium";

interface SourceView {
  label: string;
  badge: string;
  note: string | null;
}

/** Como a tela descreve a situação da fonte: oficial, da empresa (validada ou não), aguardando ato ou tabela oficial. */
function describeSource(source: ReformaRuleSource): SourceView {
  switch (source.status) {
    case "oficial":
      return { label: "Fonte oficial", badge: "bg-success/10 text-success", note: null };
    case "configurada_empresa":
      return {
        label: "Configurada pela empresa",
        badge: "bg-warning/10 text-warning",
        note: source.validatedBy ? "Validada pelo contador." : "Regra da empresa, ainda sem validação do contador.",
      };
    case "pendente_fonte":
      return { label: "Aguardando ato oficial", badge: "bg-warning/10 text-warning", note: "O ato que fixa esta alíquota ainda não foi publicado. Nenhum valor desta linha vale." };
    case "tabela_oficial":
      return { label: "Tabela oficial", badge: "bg-success/10 text-success", note: null };
    default:
      return { label: "Fonte não identificada", badge: "bg-muted text-foreground", note: "Confira com o contador antes de usar este valor." };
  }
}

function SourcePanel({ source }: { source: ReformaRuleSource }) {
  const view = describeSource(source);
  return (
    <div className="space-y-1 border-t border-border pt-2 text-xs">
      <p><span className={`${BADGE} ${view.badge}`}>{view.label}</span></p>
      <p className="break-words">{source.label}</p>
      {view.note ? <p className="text-muted-foreground">{view.note}</p> : null}
      {source.url ? (
        <a href={source.url} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline underline-offset-4">
          Ver o ato oficial<span className="sr-only"> (abre em outra aba)</span>
        </a>
      ) : null}
    </div>
  );
}

function TaxCard({ kind, line }: { kind: ReformTaxKind; line: ReformaTaxLine }) {
  const label = REFORM_TAX_LABELS[kind];
  return (
    <div role="group" aria-label={label} className="space-y-2 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{label}</h3>
        {line.informative ? <span className={`${BADGE} bg-info/10 text-info`}>Só destaque, sem cobrança nesta nota</span> : null}
      </div>
      <dl className="grid grid-cols-3 gap-2 text-sm">
        <div><dt className="text-xs text-muted-foreground">Base</dt><dd className="tabular-nums">{brl(line.baseCents)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Alíquota</dt><dd className="tabular-nums">{ppmToPercent(line.ratePpm)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Valor</dt><dd className="font-semibold tabular-nums">{brl(line.amountCents)}</dd></div>
      </dl>
      <SourcePanel source={line.source} />
    </div>
  );
}

/** Resultado como o servidor devolveu: só IBS, CBS e IS; valores e alíquotas sem nenhuma conta na tela. */
function SimulationResult({ preview }: { preview: ReformaPreview }) {
  const lines = preview.items.flatMap((item) => item.taxes.flatMap((line) => (isReformTaxKind(line.taxKind) ? [{ kind: line.taxKind, line }] : [])));
  const ordered = REFORM_TAX_KINDS.flatMap((kind) => lines.filter((entry) => entry.kind === kind));
  const warnings = [...preview.warnings, ...preview.items.flatMap((item) => item.warnings)];
  const totals = REFORM_TAX_KINDS.flatMap((kind) => {
    const total = preview.result.totals[kind];
    return total ? [{ kind, amountCents: total.amountCents }] : [];
  });
  return (
    <section aria-label="Resultado da simulação" className="space-y-3 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">{`Fato gerador em ${dateBr(preview.factDate)}`}</p>
        <FiscalEnvironmentSeal environment="simulacao" />
      </div>
      {ordered.length === 0 ? (
        <p className="text-sm">O servidor não devolveu IBS nem CBS para este item na data informada. Confira o cClassTrib e a data do fato gerador.</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {ordered.map((entry, index) => <TaxCard key={`${entry.kind}-${index}`} kind={entry.kind} line={entry.line} />)}
        </div>
      )}
      {totals.length > 0 ? (
        <dl data-testid="reforma-totals" className="grid grid-cols-2 gap-2 rounded-md bg-muted/40 p-3 text-sm md:grid-cols-4">
          {totals.map((total) => (
            <div key={total.kind}><dt className="text-xs text-muted-foreground">{`${REFORM_TAX_LABELS[total.kind]} (total do servidor)`}</dt><dd className="font-semibold tabular-nums">{brl(total.amountCents)}</dd></div>
          ))}
        </dl>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}
        </ul>
      ) : null}
    </section>
  );
}

function SimulationFailure({ error }: { error: unknown }) {
  const info = reformaErrorInfo(error);
  return (
    <div role="alert" className="space-y-2 rounded-lg border border-danger/40 bg-danger/5 p-4 text-sm">
      <h3 className="font-semibold">Não foi possível simular</h3>
      {info.forbidden ? (
        <p>O seu perfil de acesso não permite simular impostos. Peça acesso a quem administra a empresa.</p>
      ) : info.gaps.length === 0 ? (
        <p>{info.message}</p>
      ) : (
        <ul className="list-disc space-y-1 pl-5">
          {info.gaps.map((gap, index) => (
            <li key={`${gap.code}-${index}`}>{gap.code === PENDING_SOURCE_GAP ? `Aguardando ato oficial: ${gap.message}` : `Falta: ${gap.message}`}</li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground">
        {info.gaps.length > 0
          ? "Nada foi calculado. Nenhuma alíquota é inventada: corrija o que falta, ou espere o ato oficial, e simule de novo."
          : "Nada foi calculado. Confira os dados e simule de novo."}
      </p>
    </div>
  );
}

function SimulatorBody() {
  // FUSO-TELAS: a data do fato gerador começa no dia da EMPRESA e acompanha a virada do dia enquanto a pessoa não a muda.
  const day = useBusinessDay();
  const [values, setValues] = useState<FormValues>(() => initialValues(day.today));
  useSeedDays(day, setValues, ["factDate"]);
  const rules = useOperationRules(true, values.factDate, day.today);
  const establishments = useFiscalEstablishments(true);
  const simulation = useReformaSimulation();
  const [errors, setErrors] = useState<Errors>({});

  // Sem o dia (fuso lido com erro) e sem data escolhida não há regra vigente para pedir: a pessoa escolhe a data para o simulador abrir.
  if (!rules.isEnabled && day.state !== "loading") {
    return (
      <div className="space-y-3">
        <BusinessDayNotice day={day} />
        <FieldBox label="Data do fato gerador">
          {(aria) => <Input type="date" value={values.factDate} onChange={(event) => setValues((current) => ({ ...current, factDate: event.target.value }))} {...aria} />}
        </FieldBox>
      </div>
    );
  }
  if (rules.isPending || establishments.isPending) return <ScreenState kind="loading" title="Carregando o simulador…" />;
  if (rules.isError) {
    const info = fiscalErrorInfo(rules.error);
    return info.forbidden ? (
      <ScreenState kind="forbidden" headingLevel="h2" title="Sem permissão para simular" description="O seu perfil de acesso não inclui as regras de operação. Peça acesso a quem administra a empresa." />
    ) : (
      <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as regras de operação" description={info.message} action={{ label: "Tentar de novo", onClick: () => void rules.refetch() }} />
    );
  }
  if (establishments.isError) {
    const info = fiscalErrorInfo(establishments.error);
    return <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os estabelecimentos" description={info.message} action={{ label: "Tentar de novo", onClick: () => void establishments.refetch() }} />;
  }
  const activeEstablishments = establishments.data.filter((item) => item.active);
  if (rules.data.length === 0 || activeEstablishments.length === 0) {
    return (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title={rules.data.length === 0 ? "Nenhuma regra de operação cadastrada" : "Nenhum estabelecimento ativo"}
        description={rules.data.length === 0 ? "O simulador usa uma regra de operação (venda, serviço…). Cadastre-a nas configurações fiscais." : "Cadastre o estabelecimento que emite as notas nas configurações fiscais."}
        action={{ label: "Configure a emissão", to: FISCAL_SETUP_PATH }}
      />
    );
  }

  const kindRules = rulesFor(rules.data, values.kind);
  const ruleId = kindRules.some((rule) => rule.id === values.ruleId) ? values.ruleId : (kindRules[0]?.id ?? "");
  const establishmentId = activeEstablishments.some((item) => item.id === values.establishmentId) ? values.establishmentId : (activeEstablishments[0]?.id ?? "");
  const patch = (next: Partial<FormValues>) => setValues((current) => ({ ...current, ...next }));
  const product = values.kind === "produto";
  const exterior = values.recipientKind === "exterior";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildInput({ ...values, factDate: dayForSave(values.factDate, day) }, { establishmentId, ruleId });
    if ("errors" in built) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    simulation.mutate(built.input);
  };

  const changeRecipient = (kind: ReformaRecipientKind) => {
    patch(kind === "pj" ? { recipientKind: kind, icmsTaxpayer: "1", finalConsumer: false } : { recipientKind: kind, icmsTaxpayer: "9", finalConsumer: true });
  };

  return (
    <div className="space-y-4">
      <form onSubmit={submit} noValidate aria-label="Simulador por item" className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <FieldBox label="Tipo de item">
            {(aria) => (
              <NativeSelect value={values.kind} onChange={(event) => patch({ kind: event.target.value as ReformaItemKind })} {...aria}>
                <option value="produto">Produto (NF-e)</option>
                <option value="servico">Serviço (NFS-e)</option>
              </NativeSelect>
            )}
          </FieldBox>
          {activeEstablishments.length > 1 ? (
            <FieldBox label="Estabelecimento" error={errors.establishment}>
              {(aria) => (
                <NativeSelect value={establishmentId} onChange={(event) => patch({ establishmentId: event.target.value })} {...aria}>
                  {activeEstablishments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </NativeSelect>
              )}
            </FieldBox>
          ) : null}
          <FieldBox label="Regra de operação" error={errors.rule} {...(kindRules.length === 0 ? { hint: `Não há regra de operação de ${product ? "mercadoria" : "serviço"}. Cadastre uma nas configurações fiscais.` } : {})}>
            {(aria) => (
              <NativeSelect value={ruleId} onChange={(event) => patch({ ruleId: event.target.value })} disabled={kindRules.length === 0} {...aria}>
                {kindRules.map((rule) => <option key={rule.id} value={rule.id}>{rule.name}</option>)}
              </NativeSelect>
            )}
          </FieldBox>
          <FieldBox label="Data do fato gerador" error={errors.factDate}>
            {(aria) => <Input type="date" value={values.factDate} onChange={(event) => patch({ factDate: event.target.value })} {...aria} />}
          </FieldBox>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <FieldBox label="Descrição do item" error={errors.description}>
            {(aria) => <Input value={values.description} maxLength={120} onChange={(event) => patch({ description: event.target.value })} {...aria} />}
          </FieldBox>
          {product ? (
            <>
              <FieldBox label="NCM" error={errors.ncm} hint="8 dígitos.">
                {(aria) => <Input inputMode="numeric" value={values.ncm} maxLength={8} onChange={(event) => patch({ ncm: event.target.value })} {...aria} />}
              </FieldBox>
              <FieldBox label="Origem da mercadoria">
                {(aria) => (
                  <NativeSelect value={values.origin} onChange={(event) => patch({ origin: event.target.value })} {...aria}>
                    {ORIGINS.map(([code, text]) => <option key={code} value={code}>{text}</option>)}
                  </NativeSelect>
                )}
              </FieldBox>
            </>
          ) : (
            <>
              <FieldBox label="NBS" error={errors.nbs} hint="9 dígitos.">
                {(aria) => <Input inputMode="numeric" value={values.nbs} maxLength={9} onChange={(event) => patch({ nbs: event.target.value })} {...aria} />}
              </FieldBox>
              <FieldBox label="Item da LC 116" error={errors.lc116} hint="Como no cadastro do serviço: 01.07.">
                {(aria) => <Input inputMode="decimal" value={values.lc116} maxLength={5} onChange={(event) => patch({ lc116: event.target.value })} {...aria} />}
              </FieldBox>
            </>
          )}
          <FieldBox label="cClassTrib" error={errors.cclasstrib} hint="6 dígitos. Em branco, vale o da regra de operação.">
            {(aria) => <Input inputMode="numeric" value={values.cclasstrib} maxLength={6} onChange={(event) => patch({ cclasstrib: event.target.value })} {...aria} />}
          </FieldBox>
          <FieldBox label="Quantidade" error={errors.quantity}>
            {(aria) => <Input inputMode="decimal" value={values.quantity} onChange={(event) => patch({ quantity: event.target.value })} {...aria} />}
          </FieldBox>
          <FieldBox label="Valor unitário (R$)" error={errors.unitPrice}>
            {(aria) => <Input inputMode="decimal" value={values.unitPrice} placeholder="0,00" onChange={(event) => patch({ unitPrice: event.target.value })} {...aria} />}
          </FieldBox>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <FieldBox label="Tipo do destinatário">
            {(aria) => (
              <NativeSelect value={values.recipientKind} onChange={(event) => changeRecipient(event.target.value as ReformaRecipientKind)} {...aria}>
                {RECIPIENT_KINDS.map(([code, text]) => <option key={code} value={code}>{text}</option>)}
              </NativeSelect>
            )}
          </FieldBox>
          {exterior ? null : (
            <FieldBox label="UF do destinatário" error={errors.uf}>
              {(aria) => (
                <NativeSelect value={values.uf} onChange={(event) => patch({ uf: event.target.value })} {...aria}>
                  <option value="">Escolha a UF</option>
                  {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
                </NativeSelect>
              )}
            </FieldBox>
          )}
          <FieldBox label="Município do destinatário (IBGE)" error={errors.cityIbge} hint="7 dígitos. Pode ficar em branco.">
            {(aria) => <Input inputMode="numeric" value={values.cityIbge} maxLength={7} onChange={(event) => patch({ cityIbge: event.target.value })} {...aria} />}
          </FieldBox>
          <FieldBox label="Contribuinte de ICMS">
            {(aria) => (
              <NativeSelect value={values.icmsTaxpayer} onChange={(event) => patch({ icmsTaxpayer: event.target.value as FormValues["icmsTaxpayer"] })} {...aria}>
                {ICMS_TAXPAYERS.map(([code, text]) => <option key={code} value={code}>{text}</option>)}
              </NativeSelect>
            )}
          </FieldBox>
          <label className="flex items-center gap-2 self-end pb-2 text-sm">
            <input type="checkbox" className="size-4 accent-primary" checked={values.finalConsumer} onChange={(event) => patch({ finalConsumer: event.target.checked })} />
            Consumidor final
          </label>
          {product ? (
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <input type="checkbox" className="size-4 accent-primary" checked={values.selectiveTrigger} onChange={(event) => patch({ selectiveTrigger: event.target.checked })} />
              Fato gerador do Imposto Seletivo (produção ou extração própria)
            </label>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={simulation.isPending || kindRules.length === 0 || rules.isPlaceholderData}>{simulation.isPending ? "Simulando…" : "Simular"}</Button>
          {kindRules.length === 0 ? (
            <Button asChild variant="outline"><Link to={FISCAL_SETUP_PATH}>Configure a emissão</Link></Button>
          ) : null}
        </div>
      </form>

      {simulation.isError ? <SimulationFailure error={simulation.error} /> : null}
      {simulation.isSuccess ? <SimulationResult preview={simulation.data} /> : null}
    </div>
  );
}

/**
 * F4-I6 — simulador por item da Reforma: produto ou serviço, cClassTrib e data do fato. Usa `POST /api/fiscal/preview` (nada
 * é gravado nem enviado) e mostra CBS, IBS e IS exatamente como o servidor devolveu, com a FONTE de cada alíquota. Regra
 * sem ato oficial (`pendente_fonte`) é recusada pelo servidor e a tela explica "aguardando ato oficial". O navegador não
 * calcula imposto.
 */
export function ItemSimulator() {
  const { can } = useAccess();
  const allowed = can("fiscal", "create") && can("fiscal_setup", "view");
  return (
    <section aria-labelledby="reforma-simulator-title" className="space-y-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="reforma-simulator-title" className="text-lg font-semibold">Simulador por item</h2>
          <FiscalEnvironmentSeal environment="simulacao" />
        </div>
        <p className="text-sm text-muted-foreground">Veja o IBS e a CBS de um item antes de emitir. É só simulação: nada é gravado nem enviado.</p>
      </div>
      {allowed ? (
        <SimulatorBody />
      ) : (
        <ScreenState
          kind="forbidden"
          headingLevel="h2"
          title="Sem permissão para simular"
          description="A simulação precisa do acesso a emitir notas e a ver as configurações fiscais. Peça acesso a quem administra a empresa."
        />
      )}
    </section>
  );
}
