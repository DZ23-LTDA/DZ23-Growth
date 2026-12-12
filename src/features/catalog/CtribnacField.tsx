import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";

import { suggestCtribnac } from "../../../backend/shared/src/ctribnac";
import { formatFiscalCode, normalizeFiscalCode } from "../../../backend/shared/src/fiscal-codes";
import { describedBy } from "./catalog-form";
import { FieldError, FieldWarning, NativeSelect } from "./fields";
import { useFiscalCodeSearch } from "./hooks";

export interface CtribnacFieldProps {
  /** Item da LC 116 do mesmo serviço ("01.07"): define quais códigos nacionais valem. */
  serviceCodeLc116: string;
  /** Código escolhido, com a máscara 01.07.01 (ou vazio). */
  value: string;
  onChange: (value: string) => void;
  error?: string;
}

const LABEL = "Código de tributação nacional (cTribNac)";

/**
 * F4 (ONB-T10) — código de tributação nacional do ISSQN (Lista de Serviços Nacional, Anexo B da NFS-e Nacional), que a
 * NFS-e leva em `cTribNac`. As opções são os códigos vigentes do item da LC 116 do serviço (busca na tabela oficial pelo
 * prefixo de 4 dígitos). Um código só para o item: a tela SUGERE e preenche quando a pessoa aceita; mais de um: a pessoa
 * escolhe — nunca adivinhamos. Quem confere de novo ao salvar é o servidor (tabela e coerência com a LC 116).
 */
export function CtribnacField({ serviceCodeLc116, value, onChange, error }: CtribnacFieldProps) {
  const baseId = useId();
  const inputId = `${baseId}-select`;
  const errorId = `${baseId}-erro`;
  const hintId = `${baseId}-dica`;
  const lc116 = serviceCodeLc116.trim();
  const item = normalizeFiscalCode("lc116", lc116);
  const search = useFiscalCodeSearch("ctribnac", item ?? "");
  const options = (search.data ?? []).filter((option) => item !== null && option.code.startsWith(item));
  const suggestion = item ? suggestCtribnac(item, options) : { kind: "nenhum" as const };
  const chosen = normalizeFiscalCode("ctribnac", value.trim());

  let hint: string | null = null;
  if (!item) hint = "Informe o código do serviço (LC 116) para ver os códigos nacionais dele.";
  else if (search.isFetching) hint = "Buscando os códigos nacionais do item na tabela oficial…";
  else if (search.isError) hint = "Não foi possível buscar os códigos agora. Tente de novo em instantes.";
  else if (search.isSuccess && suggestion.kind === "nenhum") hint = `Nenhum código nacional vigente para o item ${lc116}. Confira o item da LC 116.`;
  else if (suggestion.kind === "escolher") hint = `${suggestion.codes.length} códigos para o item ${lc116}: escolha um (a nota de serviço pelo emissor nacional exige).`;

  const suggested = suggestion.kind === "unico" && chosen !== suggestion.code ? suggestion.code : null;
  const suggestedDescription = suggested ? options.find((option) => option.code === suggested)?.description ?? "" : "";
  // O código gravado continua na lista mesmo se a busca ainda não trouxe (ou se saiu da tabela: o servidor avisa).
  const listed = chosen && !options.some((option) => option.code === chosen) ? [{ code: chosen, description: "código gravado" }, ...options] : options;

  return (
    <div className="space-y-1.5">
      <Field label={LABEL} id={inputId}>
        <NativeSelect
          value={chosen ? formatFiscalCode("ctribnac", chosen) : ""}
          disabled={!item}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(error ? errorId : undefined, hint ? hintId : undefined)}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Não informado</option>
          {listed.map((option) => (
            <option key={option.code} value={formatFiscalCode("ctribnac", option.code)}>
              {formatFiscalCode("ctribnac", option.code)} — {option.description}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <FieldError id={errorId} message={error} />
      {suggested ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Único código nacional do item {lc116}: {suggestedDescription}</span>
          <Button type="button" size="sm" variant="outline" className="h-11 cursor-pointer sm:h-8" onClick={() => onChange(formatFiscalCode("ctribnac", suggested))}>
            Usar {formatFiscalCode("ctribnac", suggested)}
          </Button>
        </div>
      ) : null}
      {!error ? <FieldWarning id={hintId}>{hint}</FieldWarning> : null}
    </div>
  );
}
