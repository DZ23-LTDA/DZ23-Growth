import { useState } from "react";
import { Eye, EyeOff, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import type { IntegrationProvider } from "@/types/integrations";

interface Props {
  provider: IntegrationProvider;
  disabled?: boolean;
  onSubmit: (label: string) => void;
}

export function AdvancedApiKeyPanel({ provider, disabled, onSubmit }: Props) {
  const cfg = provider.advancedApiKey;
  const [value, setValue] = useState("");
  const [visible, setVisible] = useState(false);
  if (!cfg) return null;

  return (
    <Accordion type="single" collapsible className="rounded-lg border border-dashed border-border bg-secondary/30 px-4">
      <AccordionItem value="advanced" className="border-none">
        <AccordionTrigger className="text-sm">
          <span className="flex items-center gap-2">
            <KeyRound className="h-4 w-4" /> Modo avançado — usar chave manual
          </span>
        </AccordionTrigger>
        <AccordionContent className="space-y-3 pt-2">
          <p className="text-xs text-muted-foreground">
            Recomendado apenas para desenvolvedores. Prefira o conector OAuth quando ele estiver disponivel.
          </p>
          <div className="space-y-2">
            <Label htmlFor={`key-${provider.id}`}>{cfg.label}</Label>
            <div className="flex gap-2">
              <Input
                id={`key-${provider.id}`}
                type={visible ? "text" : "password"}
                placeholder={cfg.placeholder}
                value={value}
                disabled={disabled}
                onChange={(e) => setValue(e.target.value)}
                autoComplete="off"
              />
              <Button type="button" variant="outline" size="icon" disabled={disabled} onClick={() => setVisible((v) => !v)} aria-label="Alternar visibilidade">
                {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </div>
            {cfg.helpUrl ? (
              <a href={cfg.helpUrl} target="_blank" rel="noreferrer" className="text-xs text-primary underline">
                Onde encontro essa chave?
              </a>
            ) : null}
          </div>
          <Button
            variant="secondary"
            disabled={disabled || value.trim().length < 4}
            onClick={() => {
              onSubmit(cfg.label);
              setValue("");
            }}
          >
            Salvar chave manual
          </Button>
          <p className="text-[11px] text-muted-foreground">
            A chave nao e enviada por esta tela enquanto o contrato backend seguro nao estiver disponivel.
          </p>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
