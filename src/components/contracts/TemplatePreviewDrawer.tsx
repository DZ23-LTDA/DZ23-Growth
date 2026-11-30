import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { FileText, Star, StarOff, Wand2 } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import type { ContractTemplate } from "@/types/contract-templates";
import { CONTRACT_CATEGORIES } from "@/types/contract-templates";
import { initialTemplateValues, renderTemplate } from "@/lib/contract-templates";
import { useContractTemplatesStore } from "@/stores/contractTemplatesStore";

interface Props {
  template: ContractTemplate | null;
  onClose: () => void;
  onUse: (result: { title: string; sections: { id: string; title: string; body: string }[]; templateId: string }) => void;
}

export function TemplatePreviewDrawer({ template, onClose, onUse }: Props) {
  const { favorites, toggleFavorite } = useContractTemplatesStore();
  const [values, setValues] = useState<Record<string, string>>({});
  const [tab, setTab] = useState<"preview" | "variaveis">("preview");

  // Reset local values whenever the drawer opens with a different template.
  const activeId = template?.id ?? null;
  const initial = useMemo(
    () => (template ? initialTemplateValues(template.variables) : {}),
    [template],
  );
  useEffect(() => {
    setValues(initial);
  }, [activeId, initial]);

  const preview = useMemo(
    () => (template ? renderTemplate(template, values) : null),
    [template, values],
  );

  if (!template) return null;
  const cat = CONTRACT_CATEGORIES.find((c) => c.id === template.category);
  const isFav = favorites.includes(template.id);

  const missingRequired = template.variables
    .filter((v) => v.required && !(values[v.key] ?? "").trim())
    .map((v) => v.label);

  return (
    <Sheet open onOpenChange={(v) => { if (!v) { onClose(); setValues({}); } }}>
      <SheetContent side="right" className="w-full max-w-2xl overflow-y-auto">
        <SheetHeader className="space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <SheetTitle className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-primary" />
                <span className="truncate">{template.title}</span>
              </SheetTitle>
              <SheetDescription className="mt-1">{template.summary}</SheetDescription>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {cat && <Badge variant="secondary">{cat.label}</Badge>}
                <Badge variant="outline">v{template.version}</Badge>
                {template.official && <Badge variant="outline">Oficial</Badge>}
                {template.tags.map((t) => (
                  <Badge key={t} variant="outline" className="text-[10px]">#{t}</Badge>
                ))}
              </div>
            </div>
            <Button
              size="icon"
              variant="ghost"
              aria-label={isFav ? "Remover dos favoritos" : "Adicionar aos favoritos"}
              onClick={() => toggleFavorite(template.id)}
            >
              {isFav ? <Star className="h-4 w-4 fill-amber-400 text-amber-500" /> : <StarOff className="h-4 w-4" />}
            </Button>
          </div>
        </SheetHeader>

        <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="mt-4">
          <TabsList>
            <TabsTrigger value="preview">Pré-visualização</TabsTrigger>
            <TabsTrigger value="variaveis">
              Variáveis
              <Badge variant="secondary" className="ml-1.5">{template.variables.length}</Badge>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="preview" className="mt-3">
            <ScrollArea className="h-[52vh] rounded-md border border-border bg-card p-4">
              <article className="space-y-4 text-sm leading-6">
                <h2 className="text-lg font-semibold">{preview?.title}</h2>
                {preview?.sections.map((sec) => (
                  <section key={sec.id} className="space-y-1">
                    <h3 className="text-sm font-semibold text-foreground">{sec.title}</h3>
                    <p className="whitespace-pre-line text-muted-foreground">{sec.body}</p>
                  </section>
                ))}
              </article>
            </ScrollArea>
          </TabsContent>

          <TabsContent value="variaveis" className="mt-3">
            <div className="space-y-3 rounded-md border border-border p-3">
              {template.variables.length === 0 ? (
                <p className="text-sm text-muted-foreground">Este modelo não tem variáveis.</p>
              ) : (
                template.variables.map((v) => (
                  <div key={v.key} className="space-y-1">
                    <Label className="text-xs" htmlFor={`variavel-${v.key}`}>
                      {v.label}
                      {v.required && <span className="ml-1 text-destructive">*</span>}
                      <code className="ml-2 text-[10px] text-muted-foreground">{`{{${v.key}}}`}</code>
                    </Label>
                    <Input id={`variavel-${v.key}`}
                      type={v.type === "date" ? "date" : v.type === "number" || v.type === "currency" ? "number" : "text"}
                      value={values[v.key] ?? ""}
                      onChange={(e) => setValues((s) => ({ ...s, [v.key]: e.target.value }))}
                      placeholder={v.hint}
                    />
                  </div>
                ))
              )}
            </div>
          </TabsContent>
        </Tabs>

        <Separator className="my-4" />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {missingRequired.length > 0
              ? `Preencha: ${missingRequired.join(", ")}`
              : "Todas as variáveis obrigatórias preenchidas."}
          </p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => { onClose(); setValues({}); }}>Fechar</Button>
            <Button
              onClick={() => {
                if (missingRequired.length > 0) {
                  toast.error(`Preencha: ${missingRequired.join(", ")}`);
                  setTab("variaveis");
                  return;
                }
                if (!preview) return;
                onUse({ ...preview, templateId: template.id });
                setValues({});
              }}
            >
              <Wand2 className="mr-1.5 h-3.5 w-3.5" /> Usar este modelo
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
