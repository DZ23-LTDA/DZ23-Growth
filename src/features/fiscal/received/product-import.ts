/**
 * F4-I4 — importar os produtos da nota recebida (`GET|POST /api/fiscal/v2/received/:id/product-import`): a prévia dos itens do XML
 * guardado com a sugestão de vínculo de cada um, e a confirmação com o `previewHash`.
 *
 * Só HTTP: o servidor lê o XML, sugere o vínculo (GTIN, depois código do fornecedor) e decide o que cria. Vincular a um produto
 * que já existe NÃO muda custo nem estoque; produto novo nasce com preço de venda igual ao custo da nota. Dinheiro em centavos
 * inteiros (`unitPriceCents`); o navegador só mostra e devolve o que a pessoa escolheu.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { unwrap } from "../api";

const enc = encodeURIComponent;
const base = (id: string) => `/api/fiscal/v2/received/${enc(id)}/product-import`;

export type ProductImportAction = "vincular" | "criar";

/** Item do XML como o servidor leu (`det/prod`). */
export interface ReceivedProductItem {
  itemNumber: number;
  /** Código do produto no fornecedor (cProd). */
  supplierCode: string;
  name: string;
  /** Quantidade comercial como veio no XML (até 4 casas). */
  quantity: string;
  unit: string | null;
  /** Custo unitário da nota, em centavos. */
  unitPriceCents: number;
  ncm: string | null;
  gtin: string | null;
}

export type ProductSuggestion =
  | { action: "vincular"; productId: string; productName: string; productSku: string; matchedBy: "gtin" | "codigo_fornecedor" }
  | { action: "criar" };

export interface ProductImportPreview {
  receivedId: string;
  accessKey: string;
  /** Preenchido = a nota já foi importada (a tela mostra o resultado e esconde o botão). */
  productImportId: string | null;
  items: Array<ReceivedProductItem & { suggestion: ProductSuggestion }>;
  previewHash: string;
}

export interface ProductImportChoice {
  itemNumber: number;
  action: ProductImportAction;
  productId?: string;
}

export interface ConfirmProductImportInput {
  previewHash: string;
  idempotencyKey: string;
  /** Só quando a pessoa mudou alguma sugestão; sem ela, vale a sugestão de cada item. */
  items?: ProductImportChoice[];
}

export interface ProductImportOutcome {
  replayed: boolean;
  productImportId: string;
  receivedId: string;
  accessKey: string;
  created: number;
  linked: number;
  items: Array<{ itemNumber: number; action: ProductImportAction; productId: string; productName: string; productSku: string }>;
}

export async function getProductImportPreview(id: string): Promise<ProductImportPreview> {
  const preview = unwrap<{ preview?: ProductImportPreview }>(await api.get(base(id), { skipGlobalErrorHandler: true })).preview;
  if (!preview) throw new ApiError({ code: "unknown", message: "O servidor não devolveu a prévia dos produtos da nota. Tente de novo." });
  return { ...preview, items: Array.isArray(preview.items) ? preview.items : [] };
}

export async function confirmProductImport(id: string, input: ConfirmProductImportInput): Promise<ProductImportOutcome> {
  const body = {
    previewHash: input.previewHash,
    idempotencyKey: input.idempotencyKey,
    ...(input.items ? { items: input.items } : {}),
  };
  return unwrap<ProductImportOutcome>(await api.post(base(id), body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}
