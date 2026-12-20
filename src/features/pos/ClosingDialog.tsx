import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type Closing, type InformedLine, type PaymentMethod, type Shift } from "./api";
import { ForceCloseDialog } from "./ForceCloseDialog";
import { formatCents, formatSignedCents, METHOD_LABEL, parseMoneyToCents, plural } from "./format";
import { GuardSummary } from "./GuardSummary";
import { useApprovedCardCharges, useClosingPreview, useCloseShift, useStartClosing, useTefShiftSummary } from "./hooks";
import { REASON_MAX, REASON_MIN } from "./ReasonDialog";

const CARD: ReadonlySet<PaymentMethod> = new Set<PaymentMethod>(["debito", "credito"]);
/** G-02: o forçar recebeu 409 de prévia velha — a prévia é refeita e quem aprova confere a guarda nova. */
export const FORCE_STALE_MESSAGE = "A conferência mudou: confira a guarda e force de novo.";

export interface ClosingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shift: Shift;
  canApprove: boolean;
  onDone: (closing: Closing | null) => void;
}

/**
 * F5-D7 (ADR-0008 §2.3, §2.9) — fechamento por forma de pagamento. Uma linha por forma com o esperado da prévia do servidor; no
 * fechamento CEGO o esperado só aparece depois que a contagem é gravada (e o turno tem de estar em "fechando"). Diferença
 * exige justificativa (10 a 500 caracteres) naquela forma: sem o esperado na tela, quem diz quais formas têm diferença é o
 * servidor (`422 POS_CLOSING_JUSTIFICATION_REQUIRED` com as formas). Cartão lado a lado: o registrado no caixa e as cobranças
 * aprovadas na maquininha. A guarda de pendência offline mostra aparelhos, quantidade e a venda mais antiga; só `pos.approve`
 * força. Nenhuma diferença é calculada no navegador: ela vem no resultado do servidor.
 */
export function ClosingDialog({ open, onOpenChange, shift, canApprove, onDone }: ClosingDialogProps) {
  const [nonce, setNonce] = useState(0);
  const preview = useClosingPreview(shift.id, open, nonce);
  const close = useCloseShift(shift.id);
  const start = useStartClosing();
  const keys = useRef(createIdempotencyKeeper("fechar")).current;
  const [counts, setCounts] = useState<Partial<Record<PaymentMethod, string>>>({});
  const [justifications, setJustifications] = useState<Partial<Record<PaymentMethod, string>>>({});
  const [serverNeeds, setServerNeeds] = useState<PaymentMethod[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Closing | null>(null);
  const [forceOpen, setForceOpen] = useState(false);
  const data = preview.data;
  const hasCard = (data?.lines ?? []).some((line) => CARD.has(line.method));
  const cards = useApprovedCardCharges(shift.id, open && hasCard && data?.blind === false);
  const tefSummary = useTefShiftSummary(shift.id, open && hasCard && data?.blind === false);
  const tefOpen = tefSummary.data ? tefSummary.data.open.pendente + tefSummary.data.open.incerta + tefSummary.data.open.desfazendo : 0;

  const lines = data?.lines ?? [];
  const parsed = lines.map((line) => ({ method: line.method, informedCents: parseMoneyToCents(counts[line.method] ?? "") }));
  const needsJustification = (method: PaymentMethod, expectedCents: number | null, informedCents: number | null) =>
    serverNeeds.includes(method) || (expectedCents !== null && informedCents !== null && informedCents !== expectedCents);
  const missingJustification = lines.some((line, index) => {
    if (!needsJustification(line.method, line.expectedCents, parsed[index]!.informedCents)) return false;
    const text = (justifications[line.method] ?? "").trim();
    return text.length < REASON_MIN || text.length > REASON_MAX;
  });
  const allCounted = lines.length > 0 && parsed.every((line) => line.informedCents !== null);
  const informed: InformedLine[] = parsed.map((line, index) => {
    const justification = (justifications[line.method] ?? "").trim();
    const needs = needsJustification(line.method, lines[index]!.expectedCents, line.informedCents);
    return { method: line.method, informedCents: line.informedCents ?? 0, ...(needs && justification ? { justification } : {}) };
  });
  const mustStartClosing = data?.blind === true && data.shift.status === "aberto";
  const guardBlocks = data ? !data.guard.allowed : false;

  const submit = () => {
    if (!data || !allCounted || missingJustification || close.isPending) return;
    setError(null);
    close.mutate(
      { idempotencyKey: keys.keyFor(`${data.previewHash}:${JSON.stringify(informed)}`), previewHash: data.previewHash, informed },
      {
        onSuccess: (outcome) => { keys.reset(); setResult(outcome.closing); },
        onError: (failure) => {
          const info = posErrorInfo(failure);
          setError(info.message);
          if (info.serverCode === "POS_CLOSING_JUSTIFICATION_REQUIRED" && Array.isArray(info.details.methods)) {
            setServerNeeds(info.details.methods.filter((method): method is PaymentMethod => typeof method === "string") as PaymentMethod[]);
          }
          if (info.serverCode === "POS_SHIFT_PREVIEW_STALE" || info.serverCode === "POS_SHIFT_HAS_PENDING_SYNC" || info.serverCode === "POS_SHIFT_HAS_OPEN_CARD_CHARGES") setNonce((value) => value + 1);
        },
      },
    );
  };

  const startClosing = () => {
    start.mutate({ shiftId: shift.id, idempotencyKey: keys.keyFor(`iniciar:${shift.id}:${shift.version}`) }, {
      onSuccess: () => { keys.reset(); setNonce((value) => value + 1); },
      onError: (failure) => setError(posErrorInfo(failure).message),
    });
  };

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!value && result) onDone(result); onOpenChange(value); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Fechar o turno</DialogTitle>
          <DialogDescription>Conte cada forma de pagamento e informe o valor. Diferença precisa de justificativa.</DialogDescription>
        </DialogHeader>

        {preview.isLoading ? <p role="status" className="text-sm text-muted-foreground">Carregando a prévia do fechamento…</p> : null}
        {preview.isError ? (
          <div role="alert" className="space-y-2 text-sm text-destructive">
            <p>{posErrorInfo(preview.error).message}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => setNonce((value) => value + 1)}>Tentar de novo</Button>
          </div>
        ) : null}

        {result ? (
          <ClosingResult closing={result} />
        ) : data ? (
          <div className="space-y-3 text-sm">
            {data.blind ? <p className="rounded-md bg-muted p-2">Fechamento cego: o valor esperado aparece depois que a contagem for gravada.</p> : null}
            {mustStartClosing ? (
              <div className="space-y-2 rounded-md border p-3">
                <p>Inicie o fechamento antes de contar: as vendas param enquanto você conta.</p>
                <Button type="button" onClick={startClosing} disabled={start.isPending}>Iniciar fechamento</Button>
              </div>
            ) : (
              <>
                {guardBlocks && data.guard.devices.length > 0 ? <GuardSummary devices={data.guard.devices} asAlert /> : null}
                {data.guard.cards ? (
                  <div role="alert" className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
                    <p className="font-medium">{`O turno não fecha com cobrança de cartão sem solução: ${plural(data.guard.cards.approvedWithoutSale, "aprovada sem venda", "aprovadas sem venda")}, ${plural(data.guard.cards.pendente, "pendente", "pendentes")} e ${plural(data.guard.cards.incerta, "incerta", "incertas")}.`}</p>
                    <p className="text-xs">Conclua a venda, desfaça a cobrança ou confira com a maquininha. Para fechar mesmo assim, um gerente força o fechamento (fica registrado).</p>
                  </div>
                ) : null}
                {tefSummary.data && (tefOpen > 0 || tefSummary.data.approvedWithoutSale > 0) ? (
                  <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs">
                    {`Na maquininha: ${plural(tefOpen, "cobrança em aberto", "cobranças em aberto")} e ${plural(tefSummary.data.approvedWithoutSale, "aprovada sem venda", "aprovadas sem venda")}. Consulte antes de fechar.`}
                  </p>
                ) : null}
                {/* JUNCAO-O11 (triagem O10, T8 b): desfazimento em curso não segura o fechamento, mas pode virar aprovada sem venda. */}
                {tefSummary.data && tefSummary.data.open.desfazendo > 0 ? (
                  <p role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs">
                    {`${plural(tefSummary.data.open.desfazendo, "cobrança de cartão com desfazimento em curso", "cobranças de cartão com desfazimento em curso")}. Se o desfazimento falhar, a cobrança vira aprovada sem venda depois do fechamento: confira na maquininha antes de fechar.`}
                  </p>
                ) : null}
                <ul aria-label="Contagem por forma" className="space-y-2">
                  {lines.map((line, index) => {
                    const label = METHOD_LABEL[line.method];
                    const fieldId = `contagem-${line.method}`;
                    const needs = needsJustification(line.method, line.expectedCents, parsed[index]!.informedCents);
                    const isCard = CARD.has(line.method);
                    const approved = (cards.data ?? []).filter((charge) => charge.method === line.method);
                    const serverTotal = isCard ? tefSummary.data?.approved[line.method as "debito" | "credito"] ?? { count: 0, amountCents: 0 } : null;
                    return (
                      <li key={line.method}>
                        <fieldset className="space-y-2 rounded-md border p-2">
                          <legend className="px-1 font-medium">{label}</legend>
                          {line.expectedCents !== null ? (
                            <p className="text-muted-foreground">{`${isCard ? "Registrado no caixa" : "Esperado"}: ${formatCents(line.expectedCents)}`}</p>
                          ) : null}
                          {isCard && !data.blind ? (
                            <div className="text-xs">
                              {cards.isLoading || tefSummary.isLoading ? <p>Consultando a maquininha…</p> : (
                                <>
                                  {serverTotal && tefSummary.data ? (
                                    <p>{`Aprovado na maquininha: ${plural(serverTotal.count, "cobrança", "cobranças")} · ${formatCents(serverTotal.amountCents)}`}</p>
                                  ) : tefSummary.isError ? (
                                    <p className="text-destructive">{`Não foi possível ler o resumo da maquininha: ${posErrorInfo(tefSummary.error).message}`}</p>
                                  ) : null}
                                  {approved.length > 0 ? (
                                    <ul aria-label={`Cobranças aprovadas em ${label}`}>
                                      {approved.map((charge) => <li key={charge.id}>{`${formatCents(charge.amountCents)} · NSU ${charge.nsu ?? "não informado"}${charge.brand ? ` · ${charge.brand}` : ""}`}</li>)}
                                    </ul>
                                  ) : null}
                                </>
                              )}
                            </div>
                          ) : null}
                          <div className="space-y-1">
                            <label htmlFor={fieldId} className="text-xs">{`Contado em ${label}`}</label>
                            <Input id={fieldId} inputMode="decimal" placeholder="0,00" className="h-11" value={counts[line.method] ?? ""}
                              onChange={(event) => setCounts((current) => ({ ...current, [line.method]: event.target.value }))} />
                          </div>
                          {needs ? (
                            <div className="space-y-1">
                              <label htmlFor={`${fieldId}-justificativa`} className="text-xs">{`Justificativa da diferença em ${label}`}</label>
                              <Textarea id={`${fieldId}-justificativa`} rows={2} maxLength={REASON_MAX} value={justifications[line.method] ?? ""}
                                onChange={(event) => setJustifications((current) => ({ ...current, [line.method]: event.target.value }))} />
                              <p className="text-xs text-muted-foreground">Há diferença nesta forma: escreva a justificativa (10 a 500 caracteres).</p>
                            </div>
                          ) : null}
                        </fieldset>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {error ? <p role="alert" className="text-destructive">{error}</p> : null}
          </div>
        ) : null}

        <DialogFooter className="gap-2">
          {result ? (
            <Button type="button" className="h-11" onClick={() => { onDone(result); onOpenChange(false); }}>Concluir</Button>
          ) : data && !mustStartClosing ? (
            <>
              <Button type="button" variant="ghost" className="h-11" onClick={() => onOpenChange(false)}>Voltar</Button>
              {guardBlocks ? (
                canApprove ? (
                  <Button type="button" variant="destructive" className="h-11" disabled={!allCounted || missingJustification} onClick={() => { setError(null); setForceOpen(true); }}>Forçar fechamento</Button>
                ) : null
              ) : (
                <Button type="button" className="h-11" disabled={!allCounted || missingJustification || close.isPending} aria-busy={close.isPending} onClick={submit}>Fechar o turno</Button>
              )}
            </>
          ) : (
            <Button type="button" variant="ghost" className="h-11" onClick={() => onOpenChange(false)}>Voltar</Button>
          )}
        </DialogFooter>
        {forceOpen && data ? (
          <ForceCloseDialog open onOpenChange={setForceOpen} preview={data} informed={informed} onDone={(closing) => { setForceOpen(false); setResult(closing); }}
            onStale={() => { setForceOpen(false); setError(FORCE_STALE_MESSAGE); setNonce((value) => value + 1); }} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Resultado do servidor: esperado, contado e diferença por forma (o fechamento cego revela o esperado só aqui). */
function ClosingResult({ closing }: { closing: Closing }) {
  const divergent = closing.lines.some((line) => line.differenceCents !== 0);
  return (
    <section aria-label="Resultado do fechamento" className="space-y-2 text-sm">
      <p className={divergent ? "font-medium text-destructive" : "font-medium text-emerald-700"}>
        {divergent ? `Fechamento ${closing.closingSeq} gravado com divergência.` : `Fechamento ${closing.closingSeq} gravado sem diferença.`}
      </p>
      <ul className="space-y-1">
        {closing.lines.map((line) => (
          <li key={line.method} className="rounded-md border p-2">
            <p className="font-medium">{METHOD_LABEL[line.method]}</p>
            <p>{`Esperado ${formatCents(line.expectedCents)} · Contado ${formatCents(line.informedCents)} · Diferença ${formatSignedCents(line.differenceCents)}`}</p>
            {line.justification ? <p className="text-xs text-muted-foreground">{line.justification}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
