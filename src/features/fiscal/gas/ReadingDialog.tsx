import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { awaitingDay, useBusinessDayField } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { dateBr } from "../format";
import { FIELD_ERROR_CLASS, TransportProblemAlert } from "../transport/shared";

import { normalizeDecimalText, readingErrorInfo, type GasReading, type GasUnit, type ReadingErrorInfo } from "./api";
import { useRecordGasReading } from "./hooks";
import { formatDecimalText } from "./labels";

type FieldName = "previousReadOn" | "previousDec" | "readOn" | "currentDec" | "correctionFactorDec" | "nextReadOn";
type Errors = Partial<Record<FieldName, string>>;

const FIELD_OF_CODE: Readonly<Record<string, FieldName>> = {
  GAS_READING_BACKWARDS: "currentDec",
  GAS_READING_PREVIOUS_MISMATCH: "previousDec",
  GAS_READING_DUPLICATE_DATE: "readOn",
};
const FIELDS: readonly FieldName[] = ["previousReadOn", "previousDec", "readOn", "currentDec", "correctionFactorDec", "nextReadOn"];
const DECIMAL_ERROR = "Use até 13 inteiros e até 4 casas decimais, com ponto ou vírgula.";

export interface ReadingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unit: GasUnit;
  /** Última leitura registrada: a atual dela é a anterior da próxima. */
  last: GasReading | null;
}

/**
 * F4-M8b — lançar a leitura do medidor. Os valores vão como texto decimal (até 4 casas); o navegador não converte nem compara: a
 * leitura menor que a anterior, a anterior que não confere, a mesma data e a chave reusada são recusadas pelo SERVIDOR, e a tela mostra
 * a mensagem dele no campo certo. O consumo que aparece depois de gravar é o que o servidor calculou. A chave de envio é a mesma em
 * toda nova tentativa do mesmo lançamento (rede que caiu) e muda quando o servidor diz que ela já foi usada por outra leitura.
 */
export function ReadingDialog({ open, onOpenChange, unit, last }: ReadingDialogProps) {
  const record = useRecordGasReading(unit.id);
  const [keeper] = useState(() => createIdempotencyKeeper("leitura-gas"));
  const busyRef = useRef(false);
  const [previousReadOn, setPreviousReadOn] = useState(last?.readOn ?? "");
  const [previousDec, setPreviousDec] = useState(last?.currentDec ?? "");
  // FUSO-TELAS: a data da leitura nasce no dia da EMPRESA e acompanha a virada do dia até a pessoa escolher a dela.
  const readField = useBusinessDayField();
  const readOn = readField.value;
  const [currentDec, setCurrentDec] = useState("");
  const [factor, setFactor] = useState("");
  const [nextReadOn, setNextReadOn] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<ReadingErrorInfo | null>(null);
  const [done, setDone] = useState<{ consumptionDec: string; replayed: boolean } | null>(null);

  if (!open) return null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const next: Errors = {};
    const previous = normalizeDecimalText(previousDec);
    const current = normalizeDecimalText(currentDec);
    const correction = factor.trim() === "" ? null : normalizeDecimalText(factor);
    if (!previousReadOn) next.previousReadOn = "Informe a data da leitura anterior.";
    if (previous === null) next.previousDec = DECIMAL_ERROR;
    if (!readOn) next.readOn = "Informe a data desta leitura.";
    if (current === null) next.currentDec = DECIMAL_ERROR;
    if (factor.trim() !== "" && correction === null) next.correctionFactorDec = DECIMAL_ERROR;
    if (!nextReadOn) next.nextReadOn = "Informe a data prevista da próxima leitura.";
    setErrors(next);
    if (Object.keys(next).length > 0 || previous === null || current === null) return;
    const body = { previousReadOn, previousDec: previous, readOn: readField.current(), currentDec: current, correctionFactorDec: correction, nextReadOn };
    setProblem(null);
    busyRef.current = true;
    try {
      const result = await record.mutateAsync({ ...body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) });
      keeper.reset();
      setDone({ consumptionDec: result.reading.consumptionDec, replayed: result.replayed });
    } catch (failure) {
      const info = readingErrorInfo(failure);
      if (info.serverCode === "GAS_READING_KEY_REUSED") keeper.reset();
      const byCode = info.serverCode ? FIELD_OF_CODE[info.serverCode] : undefined;
      const byField = FIELDS.find((item) => item === info.field);
      const target = byCode ?? byField;
      setErrors(target ? { [target]: info.message } : {});
      setProblem(info);
    } finally {
      busyRef.current = false;
    }
  };

  const useLast = () => {
    if (!problem?.lastReading) return;
    setPreviousReadOn(problem.lastReading.readOn);
    setPreviousDec(problem.lastReading.currentDec);
    setProblem(null);
    setErrors({});
  };

  const invalid = (field: FieldName) => (errors[field] ? true : undefined);
  const error = (field: FieldName) => (errors[field] && errors[field] !== problem?.message ? <p className={FIELD_ERROR_CLASS}>{errors[field]}</p> : null);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Lançar leitura do medidor</DialogTitle>
          <DialogDescription>Unidade {unit.unitCode} · medidor {unit.meter.serial}. Informe o que o medidor mostra; o servidor calcula o consumo.</DialogDescription>
        </DialogHeader>
        {done ? (
          <>
            <p role="status" className="rounded-md border border-success/40 bg-success/10 p-3 text-sm">
              {done.replayed ? "Esta leitura já estava registrada (mesma chave de envio). " : ""}Leitura registrada. Consumo calculado pelo servidor: {formatDecimalText(done.consumptionDec)}.
            </p>
            <DialogFooter><Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button></DialogFooter>
          </>
        ) : (
          <form onSubmit={(event) => void submit(event)} noValidate aria-label="Leitura do medidor" className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Field label="Data da leitura anterior"><Input type="date" value={previousReadOn} onChange={(event) => setPreviousReadOn(event.target.value)} aria-invalid={invalid("previousReadOn")} /></Field>
                {error("previousReadOn")}
              </div>
              <div className="space-y-1">
                <Field label="Leitura anterior"><Input inputMode="decimal" value={previousDec} autoComplete="off" onChange={(event) => setPreviousDec(event.target.value)} aria-invalid={invalid("previousDec")} /></Field>
                {error("previousDec")}
              </div>
              <div className="space-y-1">
                <Field label="Data da leitura"><Input type="date" value={readOn} onChange={(event) => readField.set(event.target.value)} aria-invalid={invalid("readOn")} /></Field>
            <BusinessDayNotice day={readField.day} />
                {error("readOn")}
              </div>
              <div className="space-y-1">
                <Field label="Leitura atual"><Input inputMode="decimal" value={currentDec} autoComplete="off" onChange={(event) => setCurrentDec(event.target.value)} aria-invalid={invalid("currentDec")} /></Field>
                {error("currentDec")}
              </div>
              <div className="space-y-1">
                <Field label="Fator de correção (opcional)"><Input inputMode="decimal" value={factor} autoComplete="off" onChange={(event) => setFactor(event.target.value)} aria-invalid={invalid("correctionFactorDec")} /></Field>
                {error("correctionFactorDec")}
              </div>
              <div className="space-y-1">
                <Field label="Próxima leitura prevista"><Input type="date" value={nextReadOn} onChange={(event) => setNextReadOn(event.target.value)} aria-invalid={invalid("nextReadOn")} /></Field>
                {error("nextReadOn")}
              </div>
            </div>
            {problem ? (
              <TransportProblemAlert info={problem}>
                  {problem.lastReading ? (
                    <div className="space-y-2 text-foreground">
                      <p>Última leitura registrada: {dateBr(problem.lastReading.readOn)}, {formatDecimalText(problem.lastReading.currentDec)}.</p>
                      <Button type="button" size="sm" variant="outline" onClick={useLast}>Usar a última leitura como anterior</Button>
                    </div>
                  ) : null}
              </TransportProblemAlert>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
              <Button type="submit" disabled={record.isPending || awaitingDay(readField.day, readOn)} aria-busy={record.isPending}>
                {record.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Registrar leitura
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
