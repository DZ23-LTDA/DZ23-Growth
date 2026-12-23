import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { makeIdempotencyKey } from "@/lib/idempotency";

import type { FiscalDocument } from "../api";
import { brl } from "../format";
import { useFiscalModels } from "../hooks";
import { percentFromPpm } from "../issue/issue-labels";
import { fiscalSetupLink } from "../paths";
import { TransportIssueProgress } from "../transport/IssueTransportDialog";
import { sourceText } from "../transport/labels";
import { TransportProblemAlert } from "../transport/shared";

import { UTILITY_MODEL_NAME, utilityErrorInfo, type CycleRef, type TagGroup, type UtilityErrorInfo, type UtilityModel, type UtilityPreview } from "./api";
import { useIssueUtility, useUtilityPreview } from "./hooks";

const PENDING_SOURCE = "TAX_RULE_PENDING_OFFICIAL_SOURCE";

interface Fix {
  label: string;
  anchor: string;
}

const NFCOM_PROFILE_FIX: Fix = { label: "Abrir o perfil dos serviços (cClass)", anchor: "perfis-nfcom" };
const NFCOM_SUBSCRIBER_FIX: Fix = { label: "Abrir os assinantes da NFCom", anchor: "assinantes-nfcom" };
const GAS_UNIT_FIX: Fix = { label: "Abrir as unidades consumidoras", anchor: "unidades-gas" };

/**
 * A próxima ação de cada problema: o cadastro certo das Configurações fiscais. Lacuna "aguardando o ato oficial" não tem cadastro a
 * corrigir (a nota sai quando o ato for publicado e carregado), então não leva a lugar nenhum.
 */
function fixesFor(model: UtilityModel, info: UtilityErrorInfo): Fix[] {
  const fixes: Fix[] = [];
  if (info.serverCode === "NFCOM_SUBSCRIBER_MISSING") fixes.push(NFCOM_SUBSCRIBER_FIX);
  if (info.serverCode === "NFCOM_PRODUCT_PROFILE_MISSING") fixes.push(NFCOM_PROFILE_FIX);
  if (info.serverCode === "NFGAS_UNIT_MISSING") fixes.push(GAS_UNIT_FIX);
  if (info.gaps.some((gap) => gap.code !== PENDING_SOURCE)) fixes.push(model === "nfcom" ? NFCOM_PROFILE_FIX : GAS_UNIT_FIX);
  return fixes.filter((fix, index) => fixes.findIndex((other) => other.anchor === fix.anchor) === index);
}

/** Texto de um valor do leiaute: `*_cents` em reais, `*_ppm` em porcentagem; o resto como veio. Só formatação. */
function fieldText(key: string, value: unknown): string {
  if (value !== null && typeof value === "object") return `${key} (${groupText(value as TagGroup)})`;
  if (key.endsWith("_cents") && typeof value === "number") return `${key.slice(0, -6)} ${brl(value)}`;
  if (key.endsWith("_ppm") && typeof value === "number") return `${key.slice(0, -4)} ${percentFromPpm(value)}`;
  return `${key} ${String(value)}`;
}

function groupText(group: TagGroup): string {
  return Object.entries(group).map(([key, value]) => fieldText(key, value)).join(" · ");
}

/** Cada linha de imposto do item, com o nome do grupo do leiaute (ICMS00, PIS, COFINS, IBSCBS). */
function itemLines(item: UtilityPreview["items"][number]): Array<{ key: string; text: string }> {
  const lines: Array<{ key: string; text: string }> = [];
  for (const [tag, group] of Object.entries(item.icms)) lines.push({ key: `icms-${tag}`, text: `ICMS · ${tag} · ${groupText(group)}` });
  if (item.pis) lines.push({ key: "pis", text: `PIS · ${groupText(item.pis)}` });
  if (item.cofins) lines.push({ key: "cofins", text: `COFINS · ${groupText(item.cofins)}` });
  if (item.ibsCbs) lines.push({ key: "ibscbs", text: `IBS/CBS · ${groupText(item.ibsCbs)}` });
  return lines;
}

export interface UtilityIssueDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: UtilityModel;
  cycle: CycleRef;
  /** "Contrato nº 12 · dezembro de 2026". */
  label: string;
  /** Nome de cada item da venda do ciclo (`itemId` → descrição), para a lacuna do servidor não citar o id interno do item. */
  itemLabels?: Record<string, string>;
}

/**
 * F4-M8b — prévia e confirmação da emissão da NFCom ou da NFGás do ciclo do contrato. O navegador nunca calcula imposto nem
 * consumo nem monta XML: a prévia traz tudo, e a confirmação manda de volta só o `previewHash` e a chave de idempotência. A chave
 * nasce com a prévia e vale para toda tentativa dela (clique duplo, rede que caiu); prévia nova = chave nova. Prévia vencida
 * refaz e pede a confirmação de novo. Lacuna de cálculo (inclusive "aguardando o ato oficial", como FUST e FUNTTEL) bloqueia emitir.
 */
export function UtilityIssueDialog({ open, onOpenChange, model, cycle, label, itemLabels }: UtilityIssueDialogProps) {
  const [nonce, setNonce] = useState(0);
  const [issued, setIssued] = useState<FiscalDocument | null>(null);
  const models = useFiscalModels();
  if (!open) return null;
  const name = UTILITY_MODEL_NAME[model];
  const simulated = models.data?.provider.simulated === true;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Emitir {name}</DialogTitle>
          <DialogDescription>Confira os impostos calculados pelo servidor. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        {simulated ? <p className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs font-medium text-foreground">Simulação — sem valor fiscal</p> : null}
        <PreviewBody key={nonce} model={model} cycle={cycle} label={label} itemLabels={itemLabels ?? {}} nonce={nonce} issued={issued} onClose={() => onOpenChange(false)} onRefresh={() => setNonce((value) => value + 1)} onIssued={setIssued} />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  model: UtilityModel;
  cycle: CycleRef;
  label: string;
  itemLabels: Record<string, string>;
  nonce: number;
  issued: FiscalDocument | null;
  onClose: () => void;
  onRefresh: () => void;
  onIssued: (document: FiscalDocument) => void;
}

function FixLinks({ fixes, establishmentId, onClose }: { fixes: Fix[]; establishmentId: string; onClose: () => void }) {
  if (fixes.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {fixes.map((fix) => (
        <Button key={fix.anchor} asChild size="sm" variant="outline">
          <Link to={fiscalSetupLink(fix.anchor, establishmentId)} onClick={onClose}>{fix.label}</Link>
        </Button>
      ))}
    </div>
  );
}

function PreviewBody({ model, cycle, label, itemLabels, nonce, issued, onClose, onRefresh, onIssued }: BodyProps) {
  const preview = useUtilityPreview(model, cycle, nonce);
  const issue = useIssueUtility(model);
  // A chave nasce com a prévia e vale para toda tentativa dela; prévia nova (`nonce` novo, componente novo) = chave nova.
  const keyRef = useRef(makeIdempotencyKey(`emitir-${model}`));
  const busyRef = useRef(false);
  const [problem, setProblem] = useState<UtilityErrorInfo | null>(null);

  const confirm = async (data: UtilityPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      onIssued(await issue.mutateAsync({ ...cycle, previewHash: data.previewHash, idempotencyKey: keyRef.current }));
    } catch (error) {
      setProblem(utilityErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (issued) {
    return (
      <>
        <TransportIssueProgress initial={issued} />
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Calculando no servidor…</p>;

  if (preview.isError) {
    const info = utilityErrorInfo(preview.error);
    return (
      <>
        <TransportProblemAlert info={info} itemLabels={itemLabels}>
          <FixLinks fixes={fixesFor(model, info)} establishmentId={cycle.establishmentId} onClose={onClose} />
        </TransportProblemAlert>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          {info.gaps.length === 0 && info.serverCode === null ? <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button> : null}
        </DialogFooter>
      </>
    );
  }

  const data = preview.data;
  return (
    <>
      <div className="space-y-4 text-sm">
        <p className="break-words font-medium">{label}</p>
        <ul aria-label="Itens da nota" className="space-y-2">
          {data.items.map((item, index) => (
            <li key={item.itemId} className="space-y-1 rounded-md border border-border p-3">
              <p className="font-medium">Item {index + 1}</p>
              <ul aria-label={`Impostos do item ${index + 1}`} className="space-y-1">
                {itemLines(item).map((line) => <li key={line.key} className="break-words text-muted-foreground">{line.text}</li>)}
              </ul>
            </li>
          ))}
        </ul>
        <div role="group" aria-label="Totais da nota">
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 tabular-nums">
          <dt className="font-semibold">Valor da nota</dt>
          <dd className="text-right font-semibold">{brl(data.totals.documentCents)}</dd>
          {data.totals.withheldCents > 0 ? (
            <>
              <dt className="text-muted-foreground">Retenções</dt>
              <dd className="text-right">{brl(data.totals.withheldCents)}</dd>
            </>
          ) : null}
          <dt className="font-semibold">Líquido esperado</dt>
          <dd className="text-right font-semibold">{brl(data.totals.expectedNetCents)}</dd>
          </dl>
        </div>
        <section className="space-y-1">
          <h3 className="font-semibold">Regras e fontes</h3>
          <ul aria-label="Fontes das regras" className="space-y-1 text-xs text-muted-foreground">
            {data.rules.map((rule) => <li key={`${rule.id}-${rule.version}`} className="break-words">{sourceText(rule)}</li>)}
          </ul>
        </section>
        {data.warnings.length > 0 ? (
          <ul aria-label="Avisos" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
            {data.warnings.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>
        ) : null}
        <p className="rounded-md border border-border bg-muted/40 p-3">Ao confirmar, o documento é enviado ao emissor. Depois de autorizado, só se desfaz cancelando, dentro do prazo legal.</p>
        {problem ? (
          <TransportProblemAlert info={problem} itemLabels={itemLabels}>
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Abrir a prévia de novo</Button> : null}
            {problem.serverCode === "FISCAL_DOCUMENT_ALREADY_ISSUED" ? <p className="text-foreground">Feche esta janela: a nota existente aparece na lista.</p> : null}
            <FixLinks fixes={fixesFor(model, problem)} establishmentId={cycle.establishmentId} onClose={onClose} />
          </TransportProblemAlert>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={issue.isPending || data.blocked === true} aria-busy={issue.isPending} onClick={() => void confirm(data)}>
          {issue.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Confirmar e emitir
        </Button>
      </DialogFooter>
    </>
  );
}
