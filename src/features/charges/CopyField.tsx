import { Copy } from "lucide-react";
import { useId, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export type Notify = (message: string, tone: "success" | "error") => void;

export interface CopyFieldProps {
  label: string;
  value: string;
  /** Nome do botão para o leitor de tela ("Copiar linha digitável"). */
  copyName: string;
  /** Aviso depois de copiar ("Linha digitável copiada."). */
  copiedMessage: string;
  /** Quem mostra o aviso: o toast do app (`toast-notify.ts`) ou, na página pública, uma frase na tela. */
  notify: Notify;
  /** Linhas visíveis; o código do Pix é longo e quebra em várias. */
  rows?: number;
}

/**
 * F3-I4 — texto que a pessoa copia com um toque: o campo fica selecionável (se a área de transferência do
 * aparelho recusar, ela copia à mão) e o botão avisa o que foi copiado. Nada de dado pessoal aqui.
 */
export function CopyField({ label, value, copyName, copiedMessage, notify, rows = 3 }: CopyFieldProps) {
  const id = useId();
  const area = useRef<HTMLTextAreaElement>(null);

  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("sem área de transferência");
      await navigator.clipboard.writeText(value);
      notify(copiedMessage, "success");
    } catch {
      area.current?.focus();
      area.current?.select();
      notify("Não foi possível copiar sozinho. O texto está selecionado: copie com o menu do aparelho.", "error");
    }
  };

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <Textarea
          id={id}
          ref={area}
          readOnly
          value={value}
          rows={rows}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
          className="min-h-0 resize-none break-all font-mono text-xs"
        />
        <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy()}>
          <Copy aria-hidden="true" />
          <span className="sr-only">{copyName}</span>
          <span aria-hidden="true">Copiar</span>
        </Button>
      </div>
    </div>
  );
}
