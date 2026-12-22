import { useId, useRef, useState, type FormEvent } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { DEFAULT_SCALE_LABEL_FORMAT, type ScaleLabelFormat } from "@/components/pos/scale-label";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type PosSettings } from "./api";
import { usePosSettings, useUpdatePosSettings } from "./hooks";

/** Caminho da tela (a rota e a entrada em Configurações são da junção). */
export const POS_SETTINGS_PATH = "/dashboard/configuracoes/caixa";

/** O código de barras tem 13 posições: a 1ª é o "2" e a 13ª o verificador; código e valor ficam da 2ª à 12ª. */
const FIRST_POSITION = 2;
const LAST_POSITION = 12;

export const OFFLINE_SALES_WARNING =
  "Com a venda sem internet ligada, o caixa vende só em dinheiro e Pix, sem desconto, por até 24 horas e com limite de vendas na fila de cada aparelho. Quando a internet volta, o servidor confere cada venda (preço, estoque e turno) e o que não fechar aparece em Pendências.";

interface FormatText { kind: ScaleLabelFormat["kind"]; codeStart: string; codeLength: string; valueStart: string; valueLength: string }

/** Formato → texto da tela (posição humana = índice + 1). */
function toText(format: ScaleLabelFormat): FormatText {
  return {
    kind: format.kind, codeStart: String(format.codeStart + 1), codeLength: String(format.codeLength),
    valueStart: String(format.valueStart + 1), valueLength: String(format.valueLength),
  };
}

function wholeNumber(text: string): number | null {
  return /^\d{1,2}$/u.test(text.trim()) ? Number(text.trim()) : null;
}

/** Texto da tela → formato do leitor, ou o motivo de não valer (as mesmas regras do servidor, que confere de novo: 422). */
function readFormat(text: FormatText): { format: ScaleLabelFormat; problem: null } | { format: null; problem: string } {
  const parts = [
    ["código", wholeNumber(text.codeStart), wholeNumber(text.codeLength)],
    ["valor", wholeNumber(text.valueStart), wholeNumber(text.valueLength)],
  ] as const;
  for (const [label, start, length] of parts) {
    if (start === null || length === null || length < 1 || start < FIRST_POSITION || start + length - 1 > LAST_POSITION) {
      return { format: null, problem: `O ${label} tem de ficar entre a 2ª e a 12ª posição do código de barras (a 1ª é o "2" e a 13ª é o verificador).` };
    }
  }
  const [, codeStart, codeLength] = parts[0];
  const [, valueStart, valueLength] = parts[1];
  const format: ScaleLabelFormat = { kind: text.kind, codeStart: codeStart! - 1, codeLength: codeLength!, valueStart: valueStart! - 1, valueLength: valueLength! };
  const codeEnd = format.codeStart + format.codeLength - 1;
  const valueEnd = format.valueStart + format.valueLength - 1;
  if (format.codeStart <= valueEnd && format.valueStart <= codeEnd) {
    return { format: null, problem: "O código do produto e o valor não podem ocupar as mesmas posições. Ajuste o início ou o tamanho." };
  }
  return { format, problem: null };
}

const sameFormat = (a: ScaleLabelFormat, b: ScaleLabelFormat) =>
  a.kind === b.kind && a.codeStart === b.codeStart && a.codeLength === b.codeLength && a.valueStart === b.valueStart && a.valueLength === b.valueLength;

/**
 * P-D7-c — Configurações › Caixa (`pos_settings`, empresa inteira): venda sem internet (com o aviso dos limites), fechamento cego
 * e o formato da etiqueta de balança que o leitor do caixa usa. Ver: `pos.view`; gravar: `pos.approve` (o servidor confere e
 * "só os seus" recebe 403). A versão é o `updatedAt` lido: outra pessoa gravou antes → 409 e a tela oferece recarregar.
 */
export function PosSettingsForm() {
  const { can } = useAccess();
  const canApprove = can("pos", "approve");
  const query = usePosSettings();
  const data = query.data;
  // O aviso "salvas" mora aqui: depois de gravar, a versão nova remonta os campos (a `key`) e ele continua na tela.
  const [justSaved, setJustSaved] = useState(false);
  if (query.isError && !data) {
    const info = posErrorInfo(query.error);
    return info.forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" />
      : <ScreenState kind="error" headingLevel="h2" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }
  if (!data) return <ScreenState kind="loading" headingLevel="h2" />;
  // A versão gravada é a `key`: recarregar (409) ou gravar traz os valores de agora para os campos, sem efeito de sincronia.
  // A região fica fixa (mesmo elemento) enquanto os campos remontam com a versão nova.
  return (
    <section role="form" aria-label="Configurações do caixa">
      <SettingsFields key={data.updatedAt ?? "sem-versao"} saved={data} canApprove={canApprove} reloading={query.isFetching} justSaved={justSaved}
        onSaved={setJustSaved} onReload={() => void query.refetch()} />
    </section>
  );
}

interface SettingsFieldsProps {
  saved: PosSettings;
  canApprove: boolean;
  reloading: boolean;
  justSaved: boolean;
  onSaved: (saved: boolean) => void;
  onReload: () => void;
}

function SettingsFields({ saved, canApprove, reloading, justSaved, onSaved, onReload }: SettingsFieldsProps) {
  const id = useId();
  const mutation = useUpdatePosSettings();
  const keys = useRef(createIdempotencyKeeper("pos-config")).current;
  const [offlineSales, setOfflineSales] = useState(saved.offlineSalesEnabled);
  const [blind, setBlind] = useState(saved.blindClosing);
  const [format, setFormat] = useState<FormatText>(() => toText(saved.scaleLabelFormat ?? DEFAULT_SCALE_LABEL_FORMAT));
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  const parsed = readFormat(format);
  // Sem mudança no formato e nada gravado antes: continua `null` (o padrão do leitor), sem gravar uma cópia do padrão.
  const formatToSend = parsed.format && saved.scaleLabelFormat === null && sameFormat(parsed.format, DEFAULT_SCALE_LABEL_FORMAT) ? null : parsed.format;
  const disabled = !canApprove || mutation.isPending;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canApprove || mutation.isPending || parsed.problem !== null) return;
    setError(null);
    onSaved(false);
    setStale(false);
    const values = { offlineSalesEnabled: offlineSales, blindClosing: blind, scaleLabelFormat: formatToSend, expectedUpdatedAt: saved.updatedAt };
    mutation.mutate({ idempotencyKey: keys.keyFor(JSON.stringify(values)), ...values }, {
      onSuccess: () => { keys.reset(); onSaved(true); },
      onError: (failure) => {
        const info = posErrorInfo(failure);
        setError(info.message);
        if (info.serverCode === "POS_SETTINGS_STALE") {
          keys.reset();
          setStale(true);
        }
      },
    });
  };

  const field = (name: keyof Omit<FormatText, "kind">, label: string) => (
    <div className="space-y-1">
      <label htmlFor={`${id}-${name}`} className="text-xs">{label}</label>
      <Input id={`${id}-${name}`} inputMode="numeric" className="h-11" value={format[name]} disabled={disabled}
        onChange={(event) => setFormat((current) => ({ ...current, [name]: event.target.value }))} />
    </div>
  );

  return (
    <form className="max-w-2xl space-y-4 text-sm" onSubmit={submit}>
      {!canApprove ? <p className="rounded-md bg-muted p-2">Só quem aprova no caixa muda estas configurações.</p> : null}

      <fieldset className="space-y-2 rounded-md border p-3">
        <legend className="px-1 font-medium">Venda sem internet</legend>
        <label className="flex items-center gap-2">
          <input type="checkbox" className="h-5 w-5" checked={offlineSales} disabled={disabled} onChange={(event) => setOfflineSales(event.target.checked)} />
          <span>Venda sem internet</span>
        </label>
        {offlineSales ? <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">{OFFLINE_SALES_WARNING}</p> : (
          <p className="text-xs text-muted-foreground">Desligada: sem internet, o carrinho fica na tela até a conexão voltar.</p>
        )}
      </fieldset>

      <fieldset className="space-y-2 rounded-md border p-3">
        <legend className="px-1 font-medium">Fechamento do turno</legend>
        <label className="flex items-center gap-2">
          <input type="checkbox" className="h-5 w-5" checked={blind} disabled={disabled} onChange={(event) => setBlind(event.target.checked)} />
          <span>Fechamento cego</span>
        </label>
        <p className="text-xs text-muted-foreground">Ligado, quem fecha conta o dinheiro sem ver o valor esperado; o esperado aparece depois que a contagem é gravada.</p>
      </fieldset>

      <fieldset className="space-y-3 rounded-md border p-3">
        <legend className="px-1 font-medium">Etiqueta de balança</legend>
        <p className="text-xs text-muted-foreground">
          Código de barras de 13 dígitos que começa com 2. Informe onde ficam o código do produto e o valor (posições de 2 a 12).
          {saved.scaleLabelFormat === null ? " Nada gravado ainda: o caixa usa o padrão abaixo." : ""}
        </p>
        <div className="space-y-1">
          <label htmlFor={`${id}-kind`} className="text-xs">A etiqueta traz</label>
          <select id={`${id}-kind`} className="h-11 w-full rounded-md border bg-background px-2" value={format.kind} disabled={disabled}
            onChange={(event) => setFormat((current) => ({ ...current, kind: event.target.value === "peso" ? "peso" : "preco" }))}>
            <option value="preco">Preço da porção (em centavos)</option>
            <option value="peso">Peso (em gramas)</option>
          </select>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {field("codeStart", "Código do produto: começa na posição")}
          {field("codeLength", "Código do produto: quantos dígitos")}
          {field("valueStart", "Valor: começa na posição")}
          {field("valueLength", "Valor: quantos dígitos")}
        </div>
        {parsed.problem ? <p className="text-xs text-destructive">{parsed.problem}</p> : null}
      </fieldset>

      {justSaved ? <p role="status" className="text-emerald-700">Configurações do caixa salvas.</p> : null}
      {error ? (
        <div role="alert" className="space-y-2 text-destructive">
          <p>{error}</p>
          {stale ? <Button type="button" size="sm" variant="outline" disabled={reloading} onClick={onReload}>Recarregar</Button> : null}
        </div>
      ) : null}
      {canApprove ? (
        <Button type="submit" className="h-11" disabled={mutation.isPending || parsed.problem !== null || stale} aria-busy={mutation.isPending}>Salvar configurações</Button>
      ) : null}
    </form>
  );
}
