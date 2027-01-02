import { useEffect, useRef } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

function download(codes: string[]) {
  const url = URL.createObjectURL(new Blob([`Códigos de recuperação DZ23\n\n${codes.join("\n")}\n`], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "dz23-codigos-de-recuperacao.txt";
  link.click();
  URL.revokeObjectURL(url);
}

async function copy(codes: string[]) {
  try {
    await navigator.clipboard.writeText(codes.join("\n"));
    toast.success("Códigos copiados.");
  } catch {
    toast.error("Não foi possível copiar. Baixe o arquivo ou anote os códigos.");
  }
}

/** Os códigos aparecem uma vez só: a pessoa copia, baixa ou anota e confirma que guardou. */
export function RecoveryCodesList({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const titleRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  return (
    <div className="space-y-3 rounded-md border border-border p-4">
      <p ref={titleRef} tabIndex={-1} className="text-sm font-medium">Guarde estes códigos em lugar seguro. Eles aparecem só agora.</p>
      <p className="text-sm text-muted-foreground">Cada um vale uma vez, para entrar quando você não tiver o aparelho.</p>
      <ul aria-label="Códigos de recuperação" className="grid grid-cols-1 gap-1 font-mono text-sm sm:grid-cols-2">
        {codes.map((item) => <li key={item}>{item}</li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => void copy(codes)}>Copiar códigos</Button>
        <Button type="button" variant="outline" onClick={() => download(codes)}>Baixar códigos</Button>
        <Button type="button" onClick={onDone}>Já guardei os códigos</Button>
      </div>
    </div>
  );
}
