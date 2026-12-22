import { useMemo, useRef, useState, type FormEvent, type Ref } from "react";
import { ScanLine } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  findCatalogProductByCode,
  matchProductByCode,
  productCodes,
  useCatalogProductSearch,
  useCatalogProducts,
} from "@/features/catalog/lookups";
import { formatBRL } from "@/lib/money";
import { effectiveProductPrice } from "@/lib/product-pricing";
import type { Product } from "@/types/sofia";
import { useDebounced } from "@/hooks/useDebounced";

import { DEFAULT_SCALE_LABEL_FORMAT, matchesScaleCode, parseScaleLabel, type ScaleLabel, type ScaleLabelFormat } from "./scale-label";

const SEARCH_DELAY_MS = 300;
const MIN_REMOTE_SEARCH = 2;

export interface ScaleLabelHit {
  product: Product;
  label: ScaleLabel;
}

interface PosProductPickerProps {
  /** Quem não vê produtos não carrega o catálogo (o servidor negaria). */
  enabled: boolean;
  onAdd: (product: Product) => void;
  /**
   * F5-D7 (PEND-86): etiqueta de balança (EAN-13 com prefixo 2). Sem este callback, o código segue como código comum.
   * O formato (preço ou peso e as posições) é o da empresa; sem configuração, o padrão é preço.
   */
  onScaleLabel?: (hit: ScaleLabelHit) => void;
  scaleFormat?: ScaleLabelFormat;
  /** F5-D7: atalhos de teclado do caixa (F2 vai para a busca; Esc volta ao leitor). */
  readerRef?: Ref<HTMLInputElement>;
  searchRef?: Ref<HTMLInputElement>;
}

/**
 * Leitor de código de barras, busca e lista de produtos do Caixa (aba Venda).
 *
 * F2-FIX14: a lista local para em 1.000 itens do catálogo (5 × 200). Nada de corte silencioso:
 *   - com mais itens no servidor, um aviso discreto diz que a lista mostra só os primeiros;
 *   - código de barras/SKU que não está na lista local é buscado no servidor (código exato, item ou
 *     variação — o PDV vende pelo id de um ou de outro, F2-F1);
 *   - com a lista incompleta, a busca por nome também vai ao servidor.
 */
export function PosProductPicker({ enabled, onAdd, onScaleLabel, scaleFormat = DEFAULT_SCALE_LABEL_FORMAT, readerRef, searchRef }: PosProductPickerProps) {
  const lookup = useCatalogProducts({ enabled });
  const products = useMemo(() => lookup.data ?? [], [lookup.data]);
  const [search, setSearch] = useState("");
  const [barcode, setBarcode] = useState("");
  const [finding, setFinding] = useState(false);
  const findingRef = useRef(false);
  const term = useDebounced(search.trim(), SEARCH_DELAY_MS);
  const remote = useCatalogProductSearch(term, { enabled: enabled && lookup.truncated && term.length >= MIN_REMOTE_SEARCH });

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const local = products.filter(
      (p) => p.active && (!q || p.name.toLowerCase().includes(q) || productCodes(p).some((code) => code.toLowerCase().includes(q))),
    );
    if (!q || !lookup.truncated || !remote.data) return local;
    const seen = new Set(local.map((product) => product.id));
    return [...local, ...remote.data.filter((product) => product.active && !seen.has(product.id))];
  }, [products, search, lookup.truncated, remote.data]);

  /**
   * Código que PODE ser etiqueta de balança (EAN-13 com prefixo 2). G-06: a faixa 20–29 é de uso interno da loja, então o
   * código INTEIRO vale primeiro (lista local, depois busca exata no servidor); só sem produto com ele o código é lido como
   * etiqueta (produto pelo código da balança, lista local e servidor). Sem nenhum dos dois, o aviso cita as duas buscas.
   */
  const handleScaleLabel = async (code: string, label: ScaleLabel, onHit: (hit: ScaleLabelHit) => void) => {
    const whole = matchProductByCode(products, code);
    if (whole) {
      onAdd(whole);
      setBarcode("");
      return;
    }
    findingRef.current = true;
    setFinding(true);
    try {
      const wholeRemote = enabled ? await findCatalogProductByCode(code) : null;
      if (wholeRemote) {
        onAdd(wholeRemote);
        setBarcode("");
        return;
      }
      const local = products.find((product) => product.active && matchesScaleCode(product, label.productCode));
      if (local) {
        onHit({ product: local, label });
        setBarcode("");
        return;
      }
      const found = enabled ? await findCatalogProductByCode(label.productCode) : null;
      if (!found) {
        toast.error(`Nenhum produto com o código ${code} nem com o código de balança ${label.productCode}.`);
        return;
      }
      onHit({ product: found, label });
      setBarcode("");
    } catch {
      toast.error("Não foi possível consultar o catálogo agora. Tente de novo.");
    } finally {
      findingRef.current = false;
      setFinding(false);
    }
  };

  const handleBarcode = async (event: FormEvent) => {
    event.preventDefault();
    const code = barcode.trim();
    if (!code || findingRef.current) return;
    const label = onScaleLabel ? parseScaleLabel(code, scaleFormat) : null;
    if (label && onScaleLabel) {
      await handleScaleLabel(code, label, onScaleLabel);
      return;
    }
    const local = matchProductByCode(products, code);
    if (local) {
      onAdd(local);
      setBarcode("");
      return;
    }
    if (!enabled) {
      toast.error("Produto não encontrado");
      return;
    }
    findingRef.current = true;
    setFinding(true);
    try {
      const found = await findCatalogProductByCode(code);
      if (!found) {
        toast.error("Produto não encontrado");
        return;
      }
      onAdd(found);
      setBarcode("");
    } catch {
      toast.error("Não foi possível consultar o catálogo agora. Tente de novo.");
    } finally {
      findingRef.current = false;
      setFinding(false);
    }
  };

  const searchingRemote = lookup.truncated && search.trim().length >= MIN_REMOTE_SEARCH && remote.isFetching;

  return (
    <div className="space-y-3">
      <form onSubmit={(event) => void handleBarcode(event)} className="flex gap-2">
        <div className="relative flex-1">
          <ScanLine className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input ref={readerRef} className="pl-8" placeholder="Código de barras / SKU (Enter)" aria-label="Código de barras ou SKU"
            value={barcode} onChange={(e) => setBarcode(e.target.value)} />
        </div>
        <Button type="submit" variant="outline" disabled={finding} aria-busy={finding}>Adicionar</Button>
      </form>
      <Input ref={searchRef} placeholder="Buscar por nome ou SKU..." aria-label="Buscar produto por nome ou SKU" value={search}
        onChange={(e) => setSearch(e.target.value)} />
      {lookup.truncated ? (
        <p className="text-xs text-muted-foreground">
          {`Mostrando os primeiros ${lookup.loadedItems.toLocaleString("pt-BR")} itens — use a busca para achar os demais.`}
        </p>
      ) : null}
      {searchingRemote ? <p role="status" className="text-xs text-muted-foreground">Buscando no catálogo completo…</p> : null}
      <ul aria-label="Produtos" className="grid max-h-[420px] gap-2 overflow-y-auto sm:grid-cols-2">
        {filteredProducts.map((p) => (
          <li key={p.id}>
            <button type="button" onClick={() => onAdd(p)}
              className="flex w-full items-center justify-between rounded-md border p-3 text-left hover:bg-muted">
              <div>
                <p className="text-sm font-medium">{p.name}</p>
                <p className="text-xs text-muted-foreground">{p.sku}</p>
              </div>
              <span className="text-right text-sm font-semibold">
                {effectiveProductPrice(p) < p.price && <span className="mr-1 text-xs font-normal text-muted-foreground line-through">{formatBRL(p.price)}</span>}
                {formatBRL(effectiveProductPrice(p))}
              </span>
            </button>
          </li>
        ))}
        {filteredProducts.length === 0 && !searchingRemote && (
          <li className="col-span-full py-6 text-center text-sm text-muted-foreground">Nenhum produto.</li>
        )}
      </ul>
    </div>
  );
}
