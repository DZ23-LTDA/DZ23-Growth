import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAccess } from "@/features/access/useAccess";

import { formatFiscalCode } from "../../../../backend/shared/src/fiscal-codes";
import { fiscalErrorInfo } from "../api";
import { dateBr } from "../format";
import { ppmToPercent } from "../reforma/format";

import { ActorLabel } from "./ActorName";
import { useActorNames } from "./actor-names";
import type { CompanyTaxRule } from "./api";
import { useCompanyTaxRules, useRefreshFiscalSetup, useValidateTaxRule } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "./shared";

const TAX_LABEL: Record<string, string> = {
  icms: "ICMS",
  icms_st: "ICMS-ST",
  icms_difal: "DIFAL do ICMS",
  fcp: "FCP",
  ipi: "IPI",
  pis: "PIS",
  cofins: "COFINS",
  iss: "ISS",
  irrf: "IRRF",
  csll: "CSLL",
  inss: "INSS",
  pis_retido: "PIS retido",
  cofins_retido: "COFINS retido",
  cbs: "CBS",
  ibs_uf: "IBS (estadual)",
  ibs_mun: "IBS (municipal)",
  is: "Imposto Seletivo",
};

const SOURCE_STATUS_LABEL: Record<CompanyTaxRule["source"]["status"], string> = {
  oficial: "Ato oficial",
  configurada_empresa: "Configurada pela empresa",
  pendente_fonte: "Sem ato oficial publicado",
};

const MATCH_LABEL: Record<string, string> = {
  ncmPrefix: "NCM",
  cest: "CEST",
  nbs: "NBS",
  lc116: "Item da LC 116",
  cclasstrib: "cClassTrib",
  cfop: "CFOP",
  operationId: "Operação",
  regime: "Regime",
  ufOrigin: "UF de origem",
  ufDestination: "UF de destino",
  recipientIcmsTaxpayer: "Contribuinte do ICMS",
  finalConsumer: "Consumidor final",
  documentType: "Tipo de nota",
};

const taxLabel = (rule: CompanyTaxRule): string => TAX_LABEL[rule.taxKind] ?? rule.taxKind.toUpperCase();

function scopeLabel(scope: CompanyTaxRule["scope"]): string {
  switch (scope.kind) {
    case "nacional": return "Nacional";
    case "uf": return `UF ${scope.uf ?? ""}`.trim();
    case "municipio": return `Município ${scope.ibge ?? ""}`.trim();
    case "empresa": return "Toda a empresa";
    case "estabelecimento": return "Um estabelecimento";
  }
}

/** PEND-257: critério reservado da escolha por estado sobre a base do ICMS (a explicação do servidor já diz o que é). */
const isIcmsBaseChoice = (rule: CompanyTaxRule): boolean => rule.match.operationId === "base-do-icms:cbs-ibs";

function matchText(rule: CompanyTaxRule): string {
  return Object.entries(rule.match)
    .filter(([key, value]) => value !== undefined && value !== "" && !(key === "operationId" && isIcmsBaseChoice(rule)))
    .map(([key, value]) => `${MATCH_LABEL[key] ?? key}: ${typeof value === "boolean" ? (value ? "sim" : "não") : key === "lc116" ? formatFiscalCode("lc116", String(value)) : String(value)}`)
    .join(" · ");
}

const isWebLink = (url: string): boolean => /^https?:\/\//iu.test(url);

/**
 * F4-H2 (item 3) — regras tributárias da empresa, com a fonte (ato e situação), a origem, a explicação do servidor e quem
 * validou. A regra que a empresa configurou e o contador ainda não validou aparece marcada e IMPEDE a emissão automática (a
 * nota vira pendência). A regra sem ato oficial fica num bloco à parte: o cálculo a recusa e não há o que fazer até o ato ser
 * publicado. Validar é ato de `fiscal_setup.edit` (o contador), com confirmação; a tela não calcula nem escreve texto legal.
 */
export function CompanyTaxRulesSection() {
  const { can } = useAccess();
  const canValidate = can("fiscal_setup", "edit");
  const rules = useCompanyTaxRules();
  const refresh = useRefreshFiscalSetup();
  const [validating, setValidating] = useState<CompanyTaxRule | null>(null);
  const [done, setDone] = useState(false);
  const [conflict, setConflict] = useState<{ message: string; nonce: number } | null>(null);

  return (
    <SettingsSection
      id="regras-tributarias"
      title="Regras tributárias da empresa"
      description="De onde vem cada regra que o cálculo das notas usa e quem a validou. Regra da empresa que o contador ainda não validou impede a emissão automática: a nota vira pendência para você emitir à mão."
    >
      {rules.isPending ? <SectionLoading title="Carregando as regras tributárias…" /> : null}
      {rules.isError ? <SectionProblem error={rules.error} onRetry={() => void rules.refetch()} /> : null}
      {rules.data ? (
        <>
          {conflict ? <ProblemNote focusKey={conflict.nonce}>{conflict.message} A lista foi recarregada: confira a regra e valide de novo se ainda for o caso.</ProblemNote> : null}
          {done ? <SuccessNote>Regra validada.</SuccessNote> : null}
          {rules.data.companyRules.length === 0 ? (
            <p className="text-sm text-muted-foreground">A empresa ainda não configurou regras tributárias próprias.</p>
          ) : (
            <ul aria-label="Regras configuradas pela empresa" className="space-y-3">
              {rules.data.companyRules.map((rule) => (
                <RuleItem key={`${rule.id}-${rule.version}`} rule={rule} onValidate={canValidate && rule.awaitingValidation ? () => { setDone(false); setConflict(null); setValidating(rule); } : null} />
              ))}
            </ul>
          )}
          {!canValidate ? <ReadOnlyNote>Só quem pode editar as configurações fiscais (o contador) valida as regras da empresa. Peça a quem administra a empresa.</ReadOnlyNote> : null}
          <section aria-label="Sem fonte oficial ainda" className="space-y-3 border-t border-border pt-4">
            <h3 className="font-semibold">Sem fonte oficial ainda</h3>
            {rules.data.pendingSource.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nenhuma regra aguardando ato oficial.</p>
            ) : (
              <ul aria-label="Regras sem fonte oficial" className="space-y-3">
                {rules.data.pendingSource.map((rule) => <RuleItem key={`${rule.id}-${rule.version}`} rule={rule} onValidate={null} />)}
              </ul>
            )}
          </section>
        </>
      ) : null}
      {validating ? (
        <ValidateDialog
          rule={validating}
          onClose={() => setValidating(null)}
          onDone={() => { setValidating(null); setDone(true); }}
          onConflict={(message, nonce) => { setValidating(null); setConflict({ message, nonce }); refresh(); }}
        />
      ) : null}
    </SettingsSection>
  );
}

/** O texto do servidor cita quem validou pelo identificador: quando o nome é conhecido, ele entra no lugar. */
function explanationWith(rule: CompanyTaxRule, name: string | null): string {
  const validator = rule.source.validatedBy;
  return validator && name ? rule.explanation.replaceAll(validator, name) : rule.explanation;
}

/** Sem o nome do servidor, o mecanismo antigo (lista de pessoas da empresa) tenta achar o nome; só aqui a lista é pedida. */
function ExplanationFromMembers({ rule }: { rule: CompanyTaxRule }) {
  const { nameOf } = useActorNames();
  const validator = rule.source.validatedBy;
  return <p>{explanationWith(rule, validator ? nameOf(validator) : null)}</p>;
}

function RuleItem({ rule, onValidate }: { rule: CompanyTaxRule; onValidate: (() => void) | null }) {
  const criteria = matchText(rule);
  const serverName = rule.validatedByName?.trim() || null;
  const label = taxLabel(rule);
  return (
    <li className="space-y-2 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{label}</span>
        <span className="text-muted-foreground">{scopeLabel(rule.scope)}</span>
        {rule.awaitingValidation ? <span className="inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium">Aguardando validação do contador</span> : null}
      </div>
      {rule.source.validatedBy && !serverName ? <ExplanationFromMembers rule={rule} /> : <p>{explanationWith(rule, serverName)}</p>}
      <p className="text-muted-foreground">
        Origem: {rule.origin === "empresa" ? "Configuração da empresa" : "Catálogo nacional, estadual ou municipal"}
        {" · "}Fonte: {rule.source.act}{rule.source.article ? `, ${rule.source.article}` : ""} ({SOURCE_STATUS_LABEL[rule.source.status]})
        {" · "}A partir de {dateBr(rule.validFrom)}{rule.validTo ? ` até ${dateBr(rule.validTo)}` : ""}
        {rule.ratePpm !== null ? ` · Alíquota ${ppmToPercent(rule.ratePpm)}` : ""}
      </p>
      {criteria ? <p className="text-muted-foreground">{criteria}</p> : null}
      {rule.source.validatedBy ? <p>{isIcmsBaseChoice(rule) ? "Registrada" : "Validada"} por <ActorLabel name={serverName} id={rule.source.validatedBy} /></p> : null}
      <div className="flex flex-wrap items-center gap-3">
        {isWebLink(rule.source.url) ? (
          <a href={rule.source.url} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline-offset-2 hover:underline">
            Ver a fonte de {label}<span className="sr-only"> (abre em outra aba)</span>
          </a>
        ) : null}
        {onValidate ? <Button type="button" size="sm" variant="outline" aria-label={`Validar a regra de ${label} a partir de ${dateBr(rule.validFrom)}`} onClick={onValidate}>Validar</Button> : null}
      </div>
    </li>
  );
}

function ValidateDialog({ rule, onClose, onDone, onConflict }: { rule: CompanyTaxRule; onClose: () => void; onDone: () => void; onConflict: (message: string, nonce: number) => void }) {
  const validate = useValidateTaxRule();
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const label = taxLabel(rule);

  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      await validate.mutateAsync({ ruleId: rule.id, expectedVersion: rule.version });
      onDone();
    } catch (error) {
      nonceRef.current += 1;
      const code = (error as { details?: { serverCode?: string } } | null)?.details?.serverCode;
      const message = fiscalErrorInfo(error).message;
      if (code === "TAX_RULE_VERSION_CONFLICT") onConflict(message, nonceRef.current);
      else setProblem({ message, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Validar a regra de {label}?</DialogTitle>
          <DialogDescription>
            Ao validar, você confirma, como contador, que esta regra configurada pela empresa está correta. O DZ23 grava uma versão nova da regra com a sua validação; a anterior fica no histórico.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm">{rule.explanation}</p>
        {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
          <Button type="button" disabled={validate.isPending} aria-busy={validate.isPending} onClick={() => void confirm()}>
            {validate.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Validar a regra
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
