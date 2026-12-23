import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { restrictedText } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { useAuthStore } from "@/stores/authStore";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { inventoryErrorInfo, type CountLine, type CountRecordItem } from "./api";
import { formatDateTimeBR, formatQty } from "./format";
import { findStockProduct, useCloseCount, useCount, useLocationLabel, useLotCode, useProductNames, useProductUnits, useRecordCount, type ProductOption } from "./hooks";
import { InlineError } from "./parts";

/**
 * Produto achado na contagem que não estava na folha (o servidor o acrescenta como linha nova). FIX-O8 P-F3-b: pode vir num
 * lote que ainda não existe no sistema (código e validade do lote novo); o servidor cria o lote na aprovação.
 */
interface FoundLine {
  key: string;
  productId: string;
  lotCode: string;
  lotExpires: string;
}

function lineKey(line: CountLine): string {
  return line.lineId;
}

/**
 * F5-F3 — folha de contagem. Na contagem CEGA o saldo do sistema nunca aparece (o servidor nem o manda; e, se vier, a tela
 * não o mostra). Cada item mostra se já foi contado, quando e por quem (você ou outra pessoa). Recontar é explícito: manda o
 * `recountOf` da contagem vigente. O leitor de código (ou a digitação) leva direto ao campo do produto.
 */
export function CountSheet({ countId }: { countId: string }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canEdit = can("inventory", "edit");
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const detail = useCount(countId);
  const record = useRecordCount();
  const close = useCloseCount();
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const lotCode = useLotCode();
  const locationLabel = useLocationLabel();

  const [texts, setTexts] = useState<Record<string, string>>({});
  const [recounting, setRecounting] = useState<ReadonlySet<string>>(new Set());
  const [found, setFound] = useState<FoundLine[]>([]);
  const [scan, setScan] = useState("");
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const inputs = useRef(new Map<string, HTMLInputElement>());

  useEffect(() => {
    if (!focusKey) return;
    inputs.current.get(focusKey)?.focus();
    setFocusKey(null);
  }, [focusKey]);

  if (detail.isPending) return <p role="status" className="text-sm text-muted-foreground">Carregando a folha de contagem…</p>;
  if (detail.isError || !detail.data) return <InlineError>{inventoryErrorInfo(detail.error).message}</InlineError>;
  const { count } = detail.data;
  const editable = canEdit && (count.status === "aberta" || count.status === "contando");

  /** O que fazer com o produto lido: ir ao campo dele, avisar que já foi contado ou acrescentar como achado. */
  function placeProduct(product: ProductOption) {
    const line = count.lines.find((item) => item.productId === product.id && (!item.counted || recounting.has(item.lineId)));
    if (line) return setFocusKey(lineKey(line));
    if (count.lines.some((item) => item.productId === product.id)) {
      return setProblem(`${product.label} já foi contado. Para contar de novo, use “Recontar”.`);
    }
    const key = `novo:${product.id}`;
    setFound((current) => (current.some((item) => item.key === key) ? current : [...current, { key, productId: product.id, lotCode: "", lotExpires: "" }]));
    setFocusKey(key);
  }

  /**
   * FIX-O8 G-18: o leitor manda os caracteres e o Enter em poucos milissegundos, antes de qualquer busca de tecla chegar. No
   * Enter a tela guarda o que foi lido, limpa o campo (pronto para o próximo bip) e ESPERA a busca exata no servidor; só
   * então decide a linha. Sem produto, o texto volta ao campo para a pessoa conferir.
   */
  async function onScan(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const term = scan.trim();
    setProblem(null);
    if (!term) return;
    // FIX-J2: a busca do leitor é no catálogo; sem ver produtos, nada é pedido e o motivo aparece.
    if (!can("products")) return setProblem(restrictedText("você não vê os produtos, então a leitura do código não funciona aqui"));
    setScan("");
    let product: ProductOption | null;
    try {
      product = await findStockProduct(term);
    } catch (error) {
      setScan((current) => (current === "" ? term : current));
      return setProblem(inventoryErrorInfo(error).message);
    }
    if (!product) {
      setScan((current) => (current === "" ? term : current));
      return setProblem("Nenhum produto com este código ou nome. Confira e leia de novo.");
    }
    placeProduct(product);
  }

  const updateFound = (key: string, patch: Partial<Pick<FoundLine, "lotCode" | "lotExpires">>) =>
    setFound((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));

  function save() {
    if (record.isPending) return;
    setProblem(null);
    const items: CountRecordItem[] = [];
    const entries: Array<{ key: string; productId: string; lotId: string | null; recountOf?: string; lotCode?: string; lotExpires?: string }> = [
      ...count.lines
        .filter((line) => !line.counted || recounting.has(line.lineId))
        .map((line) => ({ key: lineKey(line), productId: line.productId, lotId: line.lotId, ...(line.counted ? { recountOf: line.lineId } : {}) })),
      ...found.map((item) => ({ key: item.key, productId: item.productId, lotId: null, lotCode: item.lotCode.trim(), lotExpires: item.lotExpires })),
    ];
    for (const entry of entries) {
      const text = (texts[entry.key] ?? "").trim();
      if (!text) continue;
      let qtyMilli: number;
      try {
        qtyMilli = parseQuantity(text);
      } catch (error) {
        return setProblem(`${productName(entry.productId)}: ${error instanceof Error ? error.message : "quantidade fora do formato."}`);
      }
      if (qtyMilli < 0) return setProblem(`${productName(entry.productId)}: a quantidade contada não pode ser negativa.`);
      if (!entry.lotCode && entry.lotExpires) {
        return setProblem(`${productName(entry.productId)}: informe o código do lote novo (a validade sozinha não identifica o lote).`);
      }
      const newLot = entry.lotCode ? { code: entry.lotCode, ...(entry.lotExpires ? { expiresOn: entry.lotExpires } : {}) } : null;
      items.push({ productId: entry.productId, lotId: entry.lotId, ...(newLot ? { newLot } : {}), qtyMilli, ...(entry.recountOf ? { recountOf: entry.recountOf } : {}) });
    }
    if (items.length === 0) return setProblem("Digite a quantidade contada de ao menos um item (0 se não achou nada).");
    record.mutate({ id: count.id, items }, {
      onSuccess: () => { setTexts({}); setRecounting(new Set()); setFound([]); toast.success("Contagem salva."); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  function finish() {
    if (close.isPending) return;
    setProblem(null);
    close.mutate(count.id, {
      onSuccess: () => toast.success("Contagem encerrada. Agora o inventário vai para a revisão de quem aprova."),
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  const qtyField = (key: string, productId: string) => (
    <Field label={`Quantidade contada de ${productName(productId)}`} className="max-w-xs">
      <Input
        ref={(element) => { if (element) inputs.current.set(key, element); else inputs.current.delete(key); }}
        inputMode="decimal"
        autoComplete="off"
        placeholder={`Ex.: 12 ou 2,5${unitOf(productId) ? ` (${unitOf(productId)})` : ""}`}
        value={texts[key] ?? ""}
        onChange={(event) => setTexts((current) => ({ ...current, [key]: event.target.value }))}
      />
    </Field>
  );

  return (
    <div className="space-y-4">
      <div className="space-y-1 text-sm">
        <p className="font-medium">{locationLabel(count.locationId)}</p>
        <p className="text-muted-foreground">
          {count.blind
            ? "Contagem cega: o saldo do sistema não aparece aqui. Conte o que está na prateleira."
            : "Contagem com o saldo do sistema à vista."}
        </p>
      </div>

      {editable ? (
        <div className="space-y-1">
          <Field label="Ler código (leitor ou digitação)">
            <Input value={scan} autoComplete="off" aria-describedby={`${count.id}-leitor`} onChange={(event) => setScan(event.target.value)} onKeyDown={(event) => void onScan(event)} />
          </Field>
          <p id={`${count.id}-leitor`} className="text-xs text-muted-foreground">Leia o código de barras, ou digite o nome ou o código e tecle Enter: o cursor vai para o campo do produto.</p>
        </div>
      ) : null}

      <ul aria-label="Itens para contar" className="space-y-3">
        {count.lines.map((line) => {
          const unit = unitOf(line.productId);
          const name = productName(line.productId);
          const recount = recounting.has(line.lineId);
          return (
            <li key={line.lineId} className="space-y-2 rounded-md border border-border p-3 text-sm">
              <p className="font-medium">{name}</p>
              {line.lotId || line.newLot ? <p className="text-muted-foreground">{`Lote ${line.newLot?.code ?? lotCode(line.lotId)}`}</p> : null}
              {!count.blind && typeof line.snapshotQtyMilli === "number" ? <p>{`Saldo no sistema: ${formatQty(line.snapshotQtyMilli, unit)}`}</p> : null}
              {line.counted && line.countedQtyMilli !== null ? (
                <>
                  <p>{`Contado: ${formatQty(line.countedQtyMilli, unit)}${line.recounts > 0 ? ` (recontado ${line.recounts}×)` : ""}`}</p>
                  <p className="text-muted-foreground">{`Contado por ${line.countedBy && line.countedBy === userId ? "você" : "outra pessoa"} em ${formatDateTimeBR(line.countedAt, companyZone)}`}</p>
                </>
              ) : null}
              {editable && (!line.counted || recount) ? qtyField(lineKey(line), line.productId) : null}
              {editable && line.counted && !recount ? (
                <Button type="button" variant="outline" size="sm" aria-label={`Recontar ${name}`} onClick={() => { setRecounting((current) => new Set([...current, line.lineId])); setFocusKey(lineKey(line)); }}>
                  Recontar
                </Button>
              ) : null}
            </li>
          );
        })}
        {found.map((item) => {
          const name = productName(item.productId);
          return (
            <li key={item.key} className="space-y-2 rounded-md border border-border p-3 text-sm">
              <p className="font-medium">{name}</p>
              <p className="text-muted-foreground">Achado na contagem (não estava na folha).</p>
              {qtyField(item.key, item.productId)}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={`Código do lote novo de ${name}`}>
                  <Input value={item.lotCode} maxLength={60} autoComplete="off" onChange={(event) => updateFound(item.key, { lotCode: event.target.value })} />
                </Field>
                <Field label={`Validade do lote novo de ${name}`}>
                  <Input type="date" value={item.lotExpires} onChange={(event) => updateFound(item.key, { lotExpires: event.target.value })} />
                </Field>
              </div>
              <p className="text-xs text-muted-foreground">Só se o produto controla lote e o lote da prateleira ainda não existe no sistema. Ele é criado quando o inventário for aprovado.</p>
            </li>
          );
        })}
      </ul>

      <InlineError>{problem}</InlineError>
      {editable ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={record.isPending} aria-busy={record.isPending} onClick={save}>{record.isPending ? "Salvando…" : "Salvar contagem"}</Button>
          <Button type="button" variant="outline" disabled={close.isPending} aria-busy={close.isPending} onClick={finish}>{close.isPending ? "Encerrando…" : "Encerrar contagem"}</Button>
        </div>
      ) : null}
    </div>
  );
}
