import { useId, useState } from "react";
import { Loader2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/http/ApiError";

import { formatFiscalCode, normalizeFiscalCode, type FiscalCodeType } from "../../../backend/shared/src/fiscal-codes";
import { describedBy } from "./catalog-form";
import { FieldError, FieldWarning } from "./fields";
import { useFiscalCodeSearch } from "./hooks";
import { useDebounced } from "@/hooks/useDebounced";

export interface FiscalCodeFieldProps {
  type: FiscalCodeType;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  /** Aviso que não bloqueia (ex.: NCM ausente). */
  warning?: string;
  /** Ajuda fixa sob o campo (ex.: a faixa que o CST pede); lida junto do campo pelo leitor de tela. */
  hint?: string;
  placeholder?: string;
  /** Id do campo de texto (para levar o foco a ele quando o servidor recusa o valor). */
  inputId?: string;
}

const SEARCH_DELAY_MS = 300;
const TYPE_NAMES: Record<FiscalCodeType, string> = {
  ncm: "NCM", cest: "CEST", nbs: "NBS", cclasstrib: "cClassTrib",
  cfop: "CFOP", cst_icms: "CST do ICMS", csosn: "CSOSN", cst_ipi: "CST do IPI", cst_pis_cofins: "CST do PIS/COFINS",
  cst_ibscbs: "CST do IBS/CBS", ibge_municipio: "Município (IBGE)", uf: "UF", lc116: "Item da LC 116", tipi: "TIPI", ind_op: "indOp",
  ctribnac: "código de tributação nacional",
  cenq: "Enquadramento do IPI (cEnq)", pais_bacen: "País (tabela do Banco Central)", nfcom_cclass: "Classificação do item da NFCom",
};

/**
 * F2-G2 — código fiscal com busca por código ou descrição na tabela oficial (F2-A5,
 * `GET /api/lookups/fiscal-codes`). Digitar "arroz" lista os NCM do arroz; escolher preenche o código
 * com a máscara oficial e mostra a descrição. Código completo digitado não consulta (economiza o
 * limite de 30 buscas por minuto); quem confere se ele existe na tabela é o servidor, ao salvar.
 */
export function FiscalCodeField({ type, label, value, onChange, error, warning, hint, placeholder, inputId: inputIdProp }: FiscalCodeFieldProps) {
  const baseId = useId();
  const inputId = inputIdProp ?? `${baseId}-input`;
  const errorId = `${baseId}-erro`;
  const warningId = `${baseId}-aviso`;
  const hintId = `${baseId}-ajuda`;
  const statusId = `${baseId}-status`;
  const [chosen, setChosen] = useState<{ code: string; description: string } | null>(null);

  const typed = value.trim();
  const complete = normalizeFiscalCode(type, typed) !== null;
  const wantsSearch = typed.length >= 2 && !complete;

  // Espera a pessoa parar de digitar antes de consultar; sem busca (vazio ou código completo), o
  // termo volta a vazio na hora.
  const term = useDebounced(wantsSearch ? typed : "", SEARCH_DELAY_MS);

  const search = useFiscalCodeSearch(type, wantsSearch ? term : "");
  const showResults = wantsSearch && term === typed;
  const results = search.data ?? [];
  const description = chosen && normalizeFiscalCode(type, typed) === chosen.code ? chosen.description : null;

  let status: string | null = null;
  if (showResults) {
    if (search.isFetching) status = "Buscando na tabela oficial…";
    else if (search.isError) {
      const rateLimited = search.error instanceof ApiError && search.error.code === "rate_limited";
      status = rateLimited
        ? "Muitas buscas em pouco tempo. Aguarde um minuto ou digite o código completo."
        : "Não foi possível buscar agora. Digite o código completo; ele é conferido ao salvar.";
    } else if (search.isSuccess) {
      status = results.length === 0
        ? "Nenhum código encontrado. Tente outra palavra ou digite o código."
        : `${results.length} ${results.length === 1 ? "código encontrado" : "códigos encontrados"}. Escolha um.`;
    }
  }

  return (
    <div className="space-y-1.5">
      <Field label={label} id={inputId}>
        <Input
          value={value}
          autoComplete="off"
          placeholder={placeholder ?? `Código ou descrição (${TYPE_NAMES[type]})`}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(error && errorId, !error && warning && warningId, hint && hintId, status && statusId)}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      <FieldError id={errorId} message={error} />
      {!error ? <FieldWarning id={warningId}>{warning}</FieldWarning> : null}
      {hint ? <p id={hintId} className="text-xs text-muted-foreground">{hint}</p> : null}
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      <p id={statusId} role="status" aria-live="polite" className="flex items-center gap-1.5 text-xs text-muted-foreground empty:hidden">
        {status && search.isFetching ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        {status}
      </p>
      {showResults && search.isSuccess && !search.isFetching && results.length > 0 ? (
        <ul aria-label={`Códigos encontrados (${TYPE_NAMES[type]})`} className="max-h-56 overflow-y-auto rounded-md border border-border bg-background">
          {results.map((option) => (
            <li key={option.code} className="border-b border-border last:border-0">
              <button
                type="button"
                className="block w-full cursor-pointer px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  setChosen(option);
                  onChange(formatFiscalCode(type, option.code));
                }}
              >
                <span className="font-mono font-medium">{formatFiscalCode(type, option.code)}</span>
                <span className="text-muted-foreground"> — {option.description}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
