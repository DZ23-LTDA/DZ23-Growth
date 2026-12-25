import { useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAccess } from "@/features/access/useAccess";
import { formatCents, formatDateBR } from "@/features/purchases/format";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { cardReconErrorMessage, fileToBase64, type ConfirmPreview, type MatchState, type MatchView } from "./api";
import { useAcquirerFile, useAcquirerFiles, useConfirmMatches, useConfirmPreview, useImportFile, useMatches } from "./hooks";

const STATE_LABEL: Record<MatchState, string> = { conciliado: "Conciliado", divergente: "Divergente", sem_par: "Sem par" };
const FILTERS: Array<{ id: MatchState | undefined; label: string }> = [
  { id: undefined, label: "Todos" },
  { id: "conciliado", label: "Conciliados" },
  { id: "divergente", label: "Divergentes" },
  { id: "sem_par", label: "Sem par" },
];
const KIND_LABEL: Record<MatchView["kind"], string> = { venda: "Venda capturada", liquidacao: "Liquidação", cancelamento: "Cancelamento", chargeback: "Chargeback" };
const REASON_LABEL: Record<string, string> = {
  valor_diferente: "valor diferente do registrado",
  arredondamento_rota_antiga: "1 centavo da rota antiga",
  taxa_acima_contratada: "taxa acima da contratada",
  taxa_abaixo_contratada: "taxa abaixo da contratada",
  data_diferente: "data diferente",
  venda_cancelada_no_pdv: "venda cancelada no caixa",
  cancelado_no_adquirente: "cancelado no adquirente",
  chargeback: "chargeback",
  ambigua: "mais de uma venda possível",
  nenhuma_venda: "nenhuma venda do caixa",
  liquido_acima_do_registrado: "líquido acima do registrado",
  parcelamento_diferente: "parcelamento diferente",
};

/** Só a liquidação casada com uma venda do caixa dá baixa no financeiro (regra do servidor, D5). */
function confirmable(match: MatchView): boolean {
  return match.kind === "liquidacao" && match.saleId !== null && match.state !== "sem_par" && match.confirmedAt === null && match.undoneAt === null;
}

/**
 * F5-D7 — aba "Cartões" do Caixa: importa o arquivo do adquirente, lista conciliado / divergente / sem par e confirma a baixa
 * no financeiro com a prévia do servidor (`previewHash`); divergência só com o aceite marcado. Recurso `reconciliation`
 * (ver; importar e confirmar = criar). O Pix não está aqui: a rota da D5 é só cartão (débito e crédito); o Pix é conferido na
 * conciliação bancária da F3.
 */
export function CardReconciliationPanel() {
  const companyZone = useCompanyZone();
  const { can, status } = useAccess();
  const canView = can("reconciliation", "view");
  const canCreate = can("reconciliation", "create");
  const files = useAcquirerFiles(status === "ready" && canView);
  const [fileId, setFileId] = useState<string | null>(null);
  const [filter, setFilter] = useState<MatchState | undefined>(undefined);
  const [selected, setSelected] = useState<string[]>([]);
  const [chosen, setChosen] = useState<File | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "erro"; text: string } | null>(null);
  const [preview, setPreview] = useState<ConfirmPreview | null>(null);
  const keys = useRef(createIdempotencyKeeper("adquirente")).current;
  const file = useAcquirerFile(fileId);
  const matches = useMatches(fileId, filter);
  const importer = useImportFile();
  const previewer = useConfirmPreview();

  if (status !== "ready") return <ScreenState kind="loading" headingLevel="h2" />;
  if (!canView) return <ScreenState kind="forbidden" headingLevel="h2" />;

  const upload = async () => {
    if (!chosen || importer.isPending) return;
    setMessage(null);
    try {
      const contentBase64 = await fileToBase64(chosen);
      const result = await importer.mutateAsync({ idempotencyKey: keys.keyFor(`${chosen.name}:${chosen.size}:${chosen.lastModified}`), fileName: chosen.name, contentBase64 });
      keys.reset();
      setFileId(result.file.id);
      setSelected([]);
      setMessage({ tone: "ok", text: result.replayed ? "Este arquivo já tinha sido importado com esta mesma chave." : `Arquivo importado: ${result.summary.lines} linhas.` });
    } catch (failure) {
      setMessage({ tone: "erro", text: cardReconErrorMessage(failure) });
    }
  };

  const toggle = (id: string) => setSelected((current) => (current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]));
  const rows = matches.data ?? [];
  const hasDivergent = rows.some((match) => selected.includes(match.id) && match.state === "divergente");

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Débito e crédito pelo arquivo do adquirente. O Pix é conferido na Conciliação bancária (Financeiro → Conciliação), não aqui.
      </p>

      {canCreate ? (
        <section aria-label="Importar arquivo do adquirente" className="flex flex-wrap items-end gap-2 rounded-lg border p-3">
          <div className="space-y-1">
            <label htmlFor="adquirente-arquivo" className="text-sm font-medium">Arquivo do adquirente (CSV)</label>
            <input id="adquirente-arquivo" type="file" accept=".csv,text/csv" className="block max-w-full text-sm"
              onChange={(event) => setChosen(event.target.files?.[0] ?? null)} />
          </div>
          <Button type="button" className="h-11" disabled={!chosen || importer.isPending} aria-busy={importer.isPending} onClick={() => void upload()}>Importar arquivo</Button>
        </section>
      ) : null}
      {message ? <p role={message.tone === "erro" ? "alert" : "status"} className={message.tone === "erro" ? "text-sm text-destructive" : "text-sm"}>{message.text}</p> : null}

      <section aria-label="Arquivos importados" className="space-y-2">
        <h2 className="text-base font-semibold">Arquivos importados</h2>
        {files.isError ? <p role="alert" className="text-sm text-destructive">{cardReconErrorMessage(files.error)}</p> : null}
        {files.isLoading ? <p role="status" className="text-sm text-muted-foreground">Carregando os arquivos…</p> : (files.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum arquivo importado ainda. Importe o arquivo do adquirente para conferir os cartões.</p>
        ) : (
          <ul className="space-y-2">
            {(files.data ?? []).map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm">
                <span>{entry.fileName}</span>
                <span className="text-xs text-muted-foreground">{`${entry.lineCount} linhas · ${formatDateBR(entry.createdAt, companyZone)}`}</span>
                <Button type="button" size="sm" variant={fileId === entry.id ? "default" : "outline"} aria-label={`Abrir ${entry.fileName}`} onClick={() => { setFileId(entry.id); setSelected([]); }}>Abrir</Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {fileId && file.data ? (
        <section aria-label="Resumo do arquivo" className="flex flex-wrap gap-x-6 gap-y-1 rounded-lg bg-muted p-3 text-sm">
          <p>{`Linhas: ${file.data.summary.lines}`}</p>
          <p>{`Conciliados: ${file.data.summary.conciliado}`}</p>
          <p>{`Divergentes: ${file.data.summary.divergente}`}</p>
          <p>{`Sem par: ${file.data.summary.semPar}`}</p>
          <p>{`Confirmados: ${file.data.summary.confirmados}`}</p>
        </section>
      ) : null}

      {fileId ? (
        <section aria-label="Casamentos" className="space-y-2">
          <div role="group" aria-label="Filtrar por estado" className="flex flex-wrap gap-2">
            {FILTERS.map((entry) => (
              <Button key={entry.label} type="button" size="sm" variant={filter === entry.id ? "default" : "outline"} aria-pressed={filter === entry.id}
                onClick={() => { setFilter(entry.id); setSelected([]); }}>
                {entry.label}
              </Button>
            ))}
          </div>
          {matches.isError ? <p role="alert" className="text-sm text-destructive">{cardReconErrorMessage(matches.error)}</p> : null}
          {matches.isLoading ? <p role="status" className="text-sm text-muted-foreground">Carregando os casamentos…</p> : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum casamento neste filtro.</p>
          ) : (
            <ul aria-label="Casamentos do arquivo" className="space-y-2">
              {rows.map((match) => (
                <li key={match.id} className="space-y-1 rounded-md border p-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    {canCreate && confirmable(match) ? (
                      <label className="ux-caixa-alvo"><input type="checkbox" className="h-5 w-5" aria-label={`Selecionar NSU ${match.line.nsu} (${STATE_LABEL[match.state]})`}
                        checked={selected.includes(match.id)} onChange={() => toggle(match.id)} /></label>
                    ) : null}
                    <span className="rounded-full border px-2 py-0.5 text-xs">{STATE_LABEL[match.state]}</span>
                    <span>{`${KIND_LABEL[match.kind]} · NSU ${match.line.nsu} · ${match.line.brand} ${match.line.method === "credito" ? "crédito" : "débito"}`}</span>
                    {match.confirmedAt ? <span className="text-xs text-emerald-700">baixa confirmada</span> : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {`Bruto ${formatCents(match.line.grossCents)} · taxa ${formatCents(match.line.mdrFeeCents)} · líquido ${formatCents(match.line.netCents)} · venda de ${formatDateBR(match.line.saleDate, companyZone)}`}
                  </p>
                  {match.reasons.length > 0 ? <p className="text-xs">{match.reasons.map((reason) => REASON_LABEL[reason] ?? reason).join("; ")}</p> : null}
                </li>
              ))}
            </ul>
          )}
          {canCreate ? (
            <Button type="button" className="h-11" disabled={selected.length === 0 || previewer.isPending} aria-busy={previewer.isPending}
              onClick={() => previewer.mutate(selected, { onSuccess: setPreview, onError: (failure) => setMessage({ tone: "erro", text: cardReconErrorMessage(failure) }) })}>
              Ver prévia da baixa
            </Button>
          ) : null}
        </section>
      ) : null}

      {preview ? (
        <ConfirmDialog preview={preview} matchIds={selected} hasDivergent={hasDivergent}
          onClose={(done) => { setPreview(null); if (done) { setSelected([]); setMessage({ tone: "ok", text: "Baixa confirmada no financeiro." }); } }} />
      ) : null}
    </div>
  );
}

function ConfirmDialog({ preview, matchIds, hasDivergent, onClose }: { preview: ConfirmPreview; matchIds: string[]; hasDivergent: boolean; onClose: (done: boolean) => void }) {
  const confirm = useConfirmMatches();
  const [accept, setAccept] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(false); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Baixa no financeiro</DialogTitle>
          <DialogDescription>O líquido entra como transferência para o banco e a taxa como despesa. Para desfazer, quem aprova desfaz o casamento.</DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm">
          <p>{`Líquido que entra no banco: ${formatCents(preview.totals.netCents)}`}</p>
          <p>{`Taxa (despesa): ${formatCents(preview.totals.expenseCents)}`}</p>
          {hasDivergent ? (
            <label className="flex items-center gap-2">
              <input type="checkbox" className="h-5 w-5" checked={accept} onChange={(event) => setAccept(event.target.checked)} aria-label="Aceitar a divergência" />
              <span>Há casamento divergente na seleção: dar baixa assim mesmo.</span>
            </label>
          ) : null}
          {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        </div>
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" onClick={() => onClose(false)}>Voltar</Button>
          <Button type="button" disabled={(hasDivergent && !accept) || confirm.isPending} aria-busy={confirm.isPending}
            onClick={() => confirm.mutate({ matchIds, previewHash: preview.previewHash, ...(hasDivergent ? { acceptDivergence: true } : {}) }, {
              onSuccess: () => onClose(true),
              onError: (failure) => setError(cardReconErrorMessage(failure)),
            })}>
            Confirmar a baixa
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
