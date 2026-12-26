import { useQueryClient } from "@tanstack/react-query";
import { FileText, Upload } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import {
  checkStatementFile,
  errorMessage,
  listStatementImports,
  serverCodeOf,
  statementKindOf,
  uploadStatement,
  uploadStatementPdf,
  type CsvMapping,
  type StatementFileKind,
  type StatementImportResult,
} from "./api";
import { guessMapping, interpretRow, mappingFromDraft, parseCsvPreview, type CsvPreview, type MappingDraft } from "./csv-preview";
import { formatDateBr, formatDateTimeBr, formatSignedCents } from "./format";
import { InlineError, NativeSelect } from "./fields";
import { useReconciliationCompanyId } from "./hooks";
import { reconciliationKeys } from "./keys";

function readText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Não foi possível ler o arquivo."));
    reader.readAsText(file);
  });
}

type Outcome =
  | { kind: "importado"; message: string; warning?: string }
  | { kind: "ja_importado"; message: string }
  | { kind: "erro"; message: string; offerOfx: boolean; retry?: boolean };

/** 503 `STATEMENT_PDF_BUSY`: o servidor já lê vários PDFs e a fila encheu; nada foi lido nem gravado. */
const PDF_BUSY_TEXT = "Muitos extratos em PDF sendo lidos agora. Aguarde alguns segundos e tente de novo.";

export interface StatementUploadProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bankAccountId: string;
  bankAccountName: string;
  /** OFX/CSV importado (ou já importado): a tela vai para "A conciliar". */
  onImported: () => void;
  /** PDF lido: abre a conferência do rascunho. */
  onPdfDraft: (batchId: string) => void;
}

const DATE_FORMATS: MappingDraft["dateFormat"][] = ["DD/MM/AAAA", "AAAA-MM-DD"];

function ColumnSelect({ label, value, headers, optional, onChange }: { label: string; value: string; headers: readonly string[]; optional?: boolean; onChange: (value: string) => void }) {
  return (
    <Field label={label}>
      <NativeSelect value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{optional ? "Não tem" : "Escolha a coluna"}</option>
        {headers.map((header) => (<option key={header} value={header}>{header}</option>))}
      </NativeSelect>
    </Field>
  );
}

/** Mapeamento das colunas do CSV com prévia (as primeiras linhas, já lidas como data, descrição e valor). */
function CsvMapper({ preview, draft, onChange }: { preview: CsvPreview; draft: MappingDraft; onChange: (draft: MappingDraft) => void }) {
  const set = <K extends keyof MappingDraft>(key: K, value: MappingDraft[K]) => onChange({ ...draft, [key]: value });
  const rows = preview.rows.map((row) => interpretRow(row, preview.headers, draft));
  return (
    <fieldset className="space-y-3 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium text-foreground">Quais colunas são quais?</legend>
      <p className="text-xs text-muted-foreground">Confira na prévia abaixo se a data, a descrição e o valor saem certos.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <ColumnSelect label="Coluna da data" value={draft.dateColumn} headers={preview.headers} onChange={(value) => set("dateColumn", value)} />
        <Field label="Formato da data">
          <NativeSelect value={draft.dateFormat} onChange={(event) => set("dateFormat", event.target.value as MappingDraft["dateFormat"])}>
            {DATE_FORMATS.map((format) => (<option key={format} value={format}>{format === "DD/MM/AAAA" ? "dia/mês/ano (31/12/2026)" : "ano-mês-dia (2026-12-31)"}</option>))}
          </NativeSelect>
        </Field>
        <ColumnSelect label="Coluna da descrição" value={draft.descriptionColumn} headers={preview.headers} onChange={(value) => set("descriptionColumn", value)} />
        <Field label="O valor vem em">
          <NativeSelect value={draft.amountMode} onChange={(event) => set("amountMode", event.target.value as MappingDraft["amountMode"])}>
            <option value="valor">Uma coluna (entrada positiva, saída negativa)</option>
            <option value="debito_credito">Duas colunas (débito e crédito)</option>
          </NativeSelect>
        </Field>
        {draft.amountMode === "valor" ? (
          <ColumnSelect label="Coluna do valor" value={draft.amountColumn} headers={preview.headers} onChange={(value) => set("amountColumn", value)} />
        ) : (
          <>
            <ColumnSelect label="Coluna de débito (saída)" value={draft.debitColumn} headers={preview.headers} onChange={(value) => set("debitColumn", value)} />
            <ColumnSelect label="Coluna de crédito (entrada)" value={draft.creditColumn} headers={preview.headers} onChange={(value) => set("creditColumn", value)} />
          </>
        )}
        <Field label="Separador de centavos">
          <NativeSelect value={draft.decimal} onChange={(event) => set("decimal", event.target.value as MappingDraft["decimal"])}>
            <option value=",">vírgula (1.234,56)</option>
            <option value=".">ponto (1234.56)</option>
          </NativeSelect>
        </Field>
        <ColumnSelect label="Coluna do documento (opcional)" value={draft.documentColumn} headers={preview.headers} optional onChange={(value) => set("documentColumn", value)} />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="pb-1 text-left text-xs text-muted-foreground">Prévia: as primeiras {rows.length} linhas do arquivo</caption>
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th scope="col" className="pr-3 font-medium">Data</th>
              <th scope="col" className="pr-3 font-medium">Descrição</th>
              <th scope="col" className="font-medium">Valor</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index} className="border-t border-border">
                <td className="py-1 pr-3">{row.date ? formatDateBr(row.date) : <span className="text-danger">não é data</span>}</td>
                <td className="break-words py-1 pr-3">{row.description || <span className="text-danger">vazia</span>}</td>
                <td className="py-1 tabular-nums">{row.amountCents === null ? <span className="text-danger">não é valor</span> : formatSignedCents(row.amountCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </fieldset>
  );
}

/** "Importar extrato": OFX e CSV (com mapeamento e prévia) entram direto; PDF vira um rascunho para conferir. */
export function StatementUpload({ open, onOpenChange, bankAccountId, bankAccountName, onImported, onPdfDraft }: StatementUploadProps) {
  const companyZone = useCompanyZone();
  const client = useQueryClient();
  const companyId = useReconciliationCompanyId();
  const fileId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [draft, setDraft] = useState<MappingDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const kind: StatementFileKind | null = file ? statementKindOf(file.name) : null;

  function reset() {
    setFile(null); setFileProblem(null); setPreview(null); setDraft(null); setOutcome(null); setBusy(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  useEffect(() => {
    if (!open) reset();
  }, [open]);

  async function choose(chosen: File | null) {
    setOutcome(null); setPreview(null); setDraft(null);
    if (!chosen) { setFile(null); setFileProblem(null); return; }
    const problem = checkStatementFile(chosen);
    setFile(chosen);
    setFileProblem(problem);
    if (problem || statementKindOf(chosen.name) !== "csv") return;
    try {
      const parsed = parseCsvPreview(await readText(chosen));
      if (!parsed) { setFileProblem("Não deu para ler este CSV: faltam o cabeçalho e as linhas. Exporte o extrato de novo ou envie o OFX."); return; }
      setPreview(parsed);
      setDraft(guessMapping(parsed.headers));
    } catch {
      setFileProblem("Não foi possível ler o arquivo. Escolha-o de novo.");
    }
  }

  const csvProblem = useMemo(() => {
    if (kind !== "csv" || !draft || !preview) return null;
    const result = mappingFromDraft(draft);
    if ("problem" in result) return result.problem;
    const bad = preview.rows.map((row) => interpretRow(row, preview.headers, draft)).findIndex((row) => row.date === null || row.amountCents === null);
    return bad >= 0 ? `Na prévia, a linha ${bad + 1} não saiu como data e valor. Troque a coluna, o formato da data ou o separador de centavos.` : null;
  }, [kind, draft, preview]);

  async function importedOn(result: StatementImportResult): Promise<string> {
    try {
      const found = (await listStatementImports(bankAccountId)).find((item) => item.id === result.importId);
      return found ? formatDateTimeBr(found.createdAt, companyZone).slice(0, 5) : "";
    } catch {
      return "";
    }
  }

  async function send() {
    if (!file || !kind || fileProblem || busy) return;
    setBusy(true);
    setOutcome(null);
    try {
      if (kind === "pdf") {
        const batch = await uploadStatementPdf(bankAccountId, file);
        await client.invalidateQueries({ queryKey: reconciliationKeys.all(companyId) });
        if (batch.status === "extraido") { onPdfDraft(batch.batchId); onOpenChange(false); return; }
        const when = formatDateTimeBr(batch.concludedAt ?? batch.reviewedAt ?? batch.createdAt, companyZone).slice(0, 5);
        setOutcome({ kind: "ja_importado", message: batch.status === "descartado" ? "Este PDF foi descartado antes. Envie de novo para ler outra vez." : `Este extrato já foi importado em ${when} — nada novo.` });
        return;
      }
      let mapping: CsvMapping | undefined;
      if (kind === "csv") {
        const result = draft ? mappingFromDraft(draft) : { problem: "Escolha as colunas." };
        if ("problem" in result) { setOutcome({ kind: "erro", message: result.problem, offerOfx: false }); return; }
        mapping = result.mapping;
      }
      const result = await uploadStatement(bankAccountId, file, mapping);
      await client.invalidateQueries({ queryKey: reconciliationKeys.all(companyId) });
      if (result.reused) {
        const when = await importedOn(result);
        setOutcome({ kind: "ja_importado", message: `Este extrato já foi importado${when ? ` em ${when}` : ""} — nada novo.` });
        return;
      }
      const repeated = result.duplicateLines > 0
        ? ` (${result.duplicateLines} ${result.duplicateLines === 1 ? "já existia e não foi repetido" : "já existiam e não foram repetidos"})`
        : "";
      setOutcome({
        kind: "importado",
        message: `${result.newLines} ${result.newLines === 1 ? "lançamento entrou" : "lançamentos entraram"} no extrato${repeated}.`,
        ...(result.accountMismatch ? { warning: "O arquivo parece ser de outra conta. Confira se escolheu a conta certa; o que entrou já está em " + bankAccountName + "." } : {}),
      });
    } catch (error) {
      if (kind === "pdf" && serverCodeOf(error) === "STATEMENT_PDF_BUSY") {
        setOutcome({ kind: "erro", message: PDF_BUSY_TEXT, offerOfx: false, retry: true });
        return;
      }
      setOutcome({ kind: "erro", message: errorMessage(error, "Não foi possível enviar o extrato. Confira a internet e tente de novo."), offerOfx: kind === "pdf" });
    } finally {
      setBusy(false);
    }
  }

  const actionLabel = kind === "pdf" ? "Ler o PDF" : "Importar extrato";
  const canSend = Boolean(file && kind && !fileProblem && !busy && (kind !== "csv" || (draft && !csvProblem)));

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title="Importar extrato"
      footer={
        outcome && (outcome.kind === "importado" || outcome.kind === "ja_importado") ? (
          <Button type="button" onClick={() => { onOpenChange(false); onImported(); }}>Ver as linhas para conciliar</Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="button" disabled={!canSend} aria-busy={busy} onClick={() => void send()}>
              {busy ? (kind === "pdf" ? "Lendo o PDF…" : "Importando…") : actionLabel}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Conta: <strong className="text-foreground">{bankAccountName}</strong>. Aceitamos OFX (o melhor), CSV e PDF de extrato com texto. O PDF não fica guardado: o DZ23 lê, mostra para você conferir e só então importa.
        </p>
        <Field label="Arquivo do extrato (OFX, CSV ou PDF)" id={fileId}>
          <Input
            id={fileId}
            ref={fileRef}
            type="file"
            accept=".ofx,.qfx,.csv,.pdf"
            onChange={(event) => void choose(event.target.files?.[0] ?? null)}
          />
        </Field>
        {file && !fileProblem ? (
          <p className="flex items-center gap-2 break-all text-sm text-muted-foreground">
            {kind === "pdf" ? <FileText className="size-4 shrink-0" aria-hidden="true" /> : <Upload className="size-4 shrink-0" aria-hidden="true" />}
            {file.name}
          </p>
        ) : null}
        <InlineError>{fileProblem}</InlineError>
        {kind === "pdf" && !fileProblem ? (
          <p className="rounded-md bg-muted/50 p-3 text-sm text-muted-foreground">
            O PDF vira um rascunho: você confere cada linha (data, descrição e valor) e vê se a soma bate com os saldos do próprio PDF antes de importar. PDF escaneado (foto) ou com senha não dá para ler: use o OFX.
          </p>
        ) : null}
        {kind === "csv" && preview && draft ? <CsvMapper preview={preview} draft={draft} onChange={setDraft} /> : null}
        {kind === "csv" && csvProblem ? <p className="text-sm text-warning">{csvProblem}</p> : null}

        {outcome ? (
          <div role={outcome.kind === "erro" ? "alert" : "status"} className="space-y-2 rounded-md border border-border bg-card p-3 text-sm">
            <p className={outcome.kind === "erro" ? "font-medium text-danger" : "font-medium text-foreground"}>{outcome.message}</p>
            {outcome.kind === "importado" && outcome.warning ? <p className="text-warning">{outcome.warning}</p> : null}
            {outcome.kind === "erro" && outcome.retry ? (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void send()}>Tentar de novo</Button>
            ) : null}
            {outcome.kind === "erro" && outcome.offerOfx ? (
              <Button type="button" size="sm" variant="outline" onClick={() => { reset(); fileRef.current?.focus(); }}>Prefiro enviar o OFX</Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </SidePanel>
  );
}
