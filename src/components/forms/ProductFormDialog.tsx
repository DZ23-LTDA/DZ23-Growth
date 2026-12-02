import { useMemo, useRef } from "react";
import { rejeitarCampo, limparInvalido } from "@/lib/focus-invalid-field";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { useCreateProduct, useUpdateProduct } from "@/services/hooks/useProducts";
import type { Product } from "@/types/sofia";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { draftFieldSetter, useDraftForm } from "@/features/drafts/useDraftForm";

interface Props { open: boolean; onOpenChange: (o: boolean) => void; product?: Product | null; products?: Product[]; initialCatalogType?: "product" | "service" }

type ProductFormState = {
  name: string;
  category: string;
  price: string;
  stock: string;
  sku: string;
  description: string;
  imageUrl: string;
  active: boolean;
  catalogType: "product" | "service";
  retailKind: "simple" | "variant" | "kit";
  parentProductId: string;
  variantLabel: string;
  kitItems: Array<{ productId: string; quantity: number }>;
  promotionEnabled: boolean;
  promotionLabel: string;
  promotionPrice: string;
  promotionStartsAt: string;
  promotionEndsAt: string;
};

const empty: ProductFormState = { name: "", category: "", price: "", stock: "0", sku: "", description: "", imageUrl: "", active: true, catalogType: "product", retailKind: "simple", parentProductId: "", variantLabel: "", kitItems: [], promotionEnabled: false, promotionLabel: "", promotionPrice: "", promotionStartsAt: "", promotionEndsAt: "" };

export function ProductFormDialog({ open, onOpenChange, product, products = [], initialCatalogType = "product" }: Props) {
  const createProduct = useCreateProduct();
  const updateProduct = useUpdateProduct();
  const initialState = useMemo((): { form: ProductFormState; skillFields: Record<string, string> } => (product
    ? {
        form: {
          name: product.name,
          category: product.category,
          price: String(product.price),
          stock: String(product.stock),
          sku: product.sku,
          description: product.description ?? "",
          imageUrl: product.imageUrl ?? "",
          active: product.active,
          catalogType: product.catalogType ?? "product",
          retailKind: product.retailKind ?? "simple",
          parentProductId: product.parentProductId ?? "",
          variantLabel: product.variantLabel ?? "",
          kitItems: product.kitItems ?? [],
          promotionEnabled: product.promotion?.status === "ativa",
          promotionLabel: product.promotion?.label ?? "",
          promotionPrice: product.promotion ? String(product.promotion.price) : "",
          promotionStartsAt: toLocalDateTime(product.promotion?.startsAt),
          promotionEndsAt: toLocalDateTime(product.promotion?.endsAt),
        },
        skillFields: product.skillFields ?? {},
      }
    : { form: { ...empty, catalogType: initialCatalogType }, skillFields: {} }), [product, initialCatalogType]);
  const draft = useDraftForm({ formKey: product ? `produtos:editar:${product.id}` : `produtos:novo:${initialCatalogType}`, initial: initialState, active: open });
  const { form, skillFields } = draft.values;
  const setForm = draftFieldSetter(draft.setValues, "form");
  const setSkillFields = draftFieldSetter(draft.setValues, "skillFields");
  const close = () => draft.requestClose(() => onOpenChange(false));

  const nomeRef = useRef<HTMLInputElement>(null);
  const precoRef = useRef<HTMLInputElement>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim()) {
      rejeitarCampo(nomeRef.current, "Nome é obrigatório");
      return;
    }
    const price = Number(form.price);
    if (!form.price || Number.isNaN(price) || price < 0) {
      rejeitarCampo(precoRef.current, "Preço inválido");
      return;
    }
    if (form.imageUrl.trim() && !isSafeImageUrl(form.imageUrl)) return toast.error("Use uma URL HTTPS válida para a foto");
    if (form.retailKind === "variant" && (!form.parentProductId || !form.variantLabel.trim())) return toast.error("Selecione o produto principal e informe a variação");
    if (form.retailKind === "kit" && form.kitItems.length === 0) return toast.error("Adicione ao menos um produto ao kit");
    if (form.promotionEnabled && (!form.promotionLabel.trim() || !form.promotionPrice || !form.promotionStartsAt || !form.promotionEndsAt)) return toast.error("Preencha os dados da promoção");
    const promotionPrice = Number(form.promotionPrice);
    if (form.promotionEnabled && (!Number.isFinite(promotionPrice) || promotionPrice < 0 || promotionPrice > price)) return toast.error("Preço promocional inválido");
    if (form.promotionEnabled && new Date(form.promotionStartsAt).getTime() >= new Date(form.promotionEndsAt).getTime()) return toast.error("O término da promoção deve ser posterior ao início");
    const cleanSkill = Object.fromEntries(
      Object.entries(skillFields).filter(([, v]) => v && v.trim() !== ""),
    );
    const data = {
      name: form.name.trim(),
      category: form.category.trim() || "Geral",
      price,
      sku: form.sku.trim() || `SKU-${Date.now().toString(36).toUpperCase()}`,
      description: form.description.trim() || undefined,
      imageUrl: form.imageUrl.trim() || undefined,
      active: form.active,
      catalogType: form.catalogType,
      retailKind: form.catalogType === "product" ? form.retailKind : "simple",
      parentProductId: form.retailKind === "variant" ? form.parentProductId : null,
      variantLabel: form.retailKind === "variant" ? form.variantLabel.trim() : null,
      kitItems: form.retailKind === "kit" ? form.kitItems : null,
      promotion: form.promotionEnabled ? { label: form.promotionLabel.trim(), price: promotionPrice, startsAt: new Date(form.promotionStartsAt).toISOString(), endsAt: new Date(form.promotionEndsAt).toISOString(), status: "ativa" as const } : null,
      skillFields: Object.keys(cleanSkill).length ? cleanSkill : undefined,
    };
    if (product) {
      updateProduct.mutate(
        { id: product.id, patch: data },
        {
          onSuccess: () => {
            toast.success(`${form.catalogType === "service" ? "Serviço" : "Produto"} atualizado`);
            draft.clearOnSave();
            onOpenChange(false);
          },
          onError: () => toast.error(`Não foi possível atualizar o ${form.catalogType === "service" ? "serviço" : "produto"}`),
        },
      );
      return;
    }
    createProduct.mutate({ ...data, stock: Number(form.stock) || 0 }, {
      onSuccess: () => {
        toast.success(`${form.catalogType === "service" ? "Serviço" : "Produto"} cadastrado com sucesso`);
        draft.clearOnSave();
        onOpenChange(false);
      },
      onError: () => toast.error(`Não foi possível cadastrar o ${form.catalogType === "service" ? "serviço" : "produto"}`),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{product ? `Editar ${form.catalogType === "service" ? "serviço" : "produto"}` : `Novo ${form.catalogType === "service" ? "serviço" : "produto"}`}</DialogTitle>
          <DialogDescription>Cadastre produtos e serviços no mesmo catálogo, com organização por tipo e categoria.</DialogDescription>
        </DialogHeader>
        <DraftRestoredNotice form={draft} />
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          <Field label="Nome *" className="sm:col-span-2">
            <Input
              ref={nomeRef}
              value={form.name}
              onChange={(e) => { limparInvalido(nomeRef.current); setForm({ ...form, name: e.target.value }); }}
            />
          </Field>
          <Field label="Tipo">
            <select disabled={Boolean(product)} className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60" value={form.catalogType} onChange={(e) => setForm({ ...form, catalogType: e.target.value as "product" | "service", stock: e.target.value === "service" ? "0" : form.stock })}>
              <option value="product">Produto</option>
              <option value="service">Serviço</option>
            </select>
          </Field>
          <Field label="Categoria"><Input value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} /></Field>
          <Field label="SKU"><Input value={form.sku} onChange={(e) => setForm({ ...form, sku: e.target.value })} /></Field>
          <Field label="Preço (R$) *"><Input type="number" step="0.01" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} /></Field>
          {/* O PDV localiza o item pelo código de barras; o campo era exibido só por um módulo de segmento. */}
          {form.catalogType === "product" ? <Field label="Código de barras (EAN)"><Input inputMode="numeric" value={skillFields.barcode ?? skillFields.ean ?? ""} onChange={(e) => setSkillFields({ ...skillFields, barcode: e.target.value })} /></Field> : null}
          {form.catalogType === "product" && form.retailKind !== "kit" ? <Field label={product ? "Saldo atual" : "Estoque inicial"}><Input type="number" min="0" step="0.001" disabled={Boolean(product)} value={form.stock} onChange={(e) => setForm({ ...form, stock: e.target.value })} />{product ? <p className="mt-1 text-xs text-muted-foreground">Use Estoque → Entrada, Saída ou Ajuste para alterar o saldo com histórico.</p> : null}</Field> : null}
          {form.catalogType === "product" && form.retailKind === "kit" ? <p className="self-end text-xs text-muted-foreground">O saldo do kit é calculado pelos componentes.</p> : null}
          {form.catalogType === "product" ? <Field label="Formato do item">
            <select className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" value={form.retailKind} onChange={(e) => setForm({ ...form, retailKind: e.target.value as ProductFormState["retailKind"], stock: e.target.value === "kit" ? "0" : form.stock, parentProductId: "", variantLabel: "", kitItems: [] })}>
              <option value="simple">Produto simples</option><option value="variant">Variação</option><option value="kit">Kit/Combo</option>
            </select>
          </Field> : null}
          {form.catalogType === "product" && form.retailKind === "variant" ? <>
            <Field label="Produto principal *"><select className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" value={form.parentProductId} onChange={(e) => setForm({ ...form, parentProductId: e.target.value })}><option value="">Selecione</option>{products.filter((item) => item.id !== product?.id && item.catalogType !== "service" && (item.retailKind ?? "simple") === "simple").map((item) => <option key={item.id} value={item.id}>{item.name} · {item.sku}</option>)}</select></Field>
            <Field label="Variação *"><Input placeholder="Ex.: Azul / M" value={form.variantLabel} onChange={(e) => setForm({ ...form, variantLabel: e.target.value })} /></Field>
          </> : null}
          {form.catalogType === "product" && form.retailKind === "kit" ? <div className="space-y-2 rounded-md border p-3 sm:col-span-2">
            <div className="flex items-center justify-between"><Label className="text-xs">Itens do kit *</Label><Button type="button" size="sm" variant="outline" onClick={() => { const candidate = products.find((item) => item.id !== product?.id && item.catalogType !== "service" && item.retailKind !== "kit" && !form.kitItems.some((kit) => kit.productId === item.id)); if (candidate) setForm({ ...form, kitItems: [...form.kitItems, { productId: candidate.id, quantity: 1 }] }); }}><Plus className="mr-1 h-4 w-4"/>Adicionar</Button></div>
            {form.kitItems.map((kit, index) => <div key={`${kit.productId}-${index}`} className="grid grid-cols-[1fr_7rem_2.5rem] gap-2"><select className="h-10 rounded-md border bg-background px-2 text-sm" value={kit.productId} onChange={(e) => setForm({ ...form, kitItems: form.kitItems.map((item, i) => i === index ? { ...item, productId: e.target.value } : item) })}>{products.filter((item) => item.id !== product?.id && item.catalogType !== "service" && item.retailKind !== "kit" && (!form.kitItems.some((selected, i) => i !== index && selected.productId === item.id))).map((item) => <option key={item.id} value={item.id}>{item.name} · {item.sku}</option>)}</select><Input type="number" min="0.001" step="0.001" value={kit.quantity} onChange={(e) => setForm({ ...form, kitItems: form.kitItems.map((item, i) => i === index ? { ...item, quantity: Number(e.target.value) } : item) })}/><Button type="button" size="icon" variant="ghost" aria-label="Remover item" onClick={() => setForm({ ...form, kitItems: form.kitItems.filter((_, i) => i !== index) })}><Trash2 className="h-4 w-4"/></Button></div>)}
            {!form.kitItems.length ? <p className="text-xs text-muted-foreground">Cadastre os componentes primeiro e depois adicione-os ao kit.</p> : null}
          </div> : null}
          {form.catalogType === "product" ? <div className="space-y-3 rounded-md border p-3 sm:col-span-2"><div className="flex items-center gap-3"><Switch checked={form.promotionEnabled} onCheckedChange={(value) => setForm({ ...form, promotionEnabled: value })}/><Label className="text-sm">Promoção com período definido</Label></div>{form.promotionEnabled ? <div className="grid gap-3 sm:grid-cols-2"><Field label="Nome da promoção *"><Input value={form.promotionLabel} onChange={(e) => setForm({ ...form, promotionLabel: e.target.value })}/></Field><Field label="Preço promocional *"><Input type="number" min="0" step="0.01" value={form.promotionPrice} onChange={(e) => setForm({ ...form, promotionPrice: e.target.value })}/></Field><Field label="Início *"><Input type="datetime-local" value={form.promotionStartsAt} onChange={(e) => setForm({ ...form, promotionStartsAt: e.target.value })}/></Field><Field label="Término *"><Input type="datetime-local" value={form.promotionEndsAt} onChange={(e) => setForm({ ...form, promotionEndsAt: e.target.value })}/></Field></div> : null}</div> : null}
          <Field label="Descrição" className="sm:col-span-2">
            <Textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <Field label="URL da foto" className="sm:col-span-2">
            <Input type="url" inputMode="url" placeholder="https://exemplo.com/produto.jpg" value={form.imageUrl} onChange={(e) => setForm({ ...form, imageUrl: e.target.value })} />
            <p className="text-xs text-muted-foreground">Cole o endereço HTTPS público. A imagem aparecerá no catálogo depois que o cadastro for validado e salvo.</p>
          </Field>
          <div className="flex items-center gap-3 sm:col-span-2">
            <Switch id="product-active" aria-label="Produto ativo no catálogo" checked={form.active} onCheckedChange={(v) => setForm({ ...form, active: v })} />
            <Label htmlFor="product-active" className="text-sm">{form.active ? "Ativo" : "Inativo"}</Label>
          </div>
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={close}>Cancelar</Button>
            <Button type="submit">{product ? "Salvar alterações" : `Cadastrar ${form.catalogType === "service" ? "serviço" : "produto"}`}</Button>
          </DialogFooter>
        </form>
        <DraftFormGuard form={draft} />
      </DialogContent>
    </Dialog>
  );
}

function isSafeImageUrl(value: string) { try { const url = new URL(value.trim()); return url.protocol === "https:" && Boolean(url.hostname); } catch { return false; } }
function toLocalDateTime(value?: string) { if (!value) return ""; const date = new Date(value); if (!Number.isFinite(date.getTime())) return ""; const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000); return local.toISOString().slice(0, 16); }

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  // O rótulo envolve o campo: sem htmlFor e sem id os dois nunca se associavam.
  return <label className={`block space-y-1.5 ${className ?? ""}`}><span className="block text-xs">{label}</span>{children}</label>;
}
