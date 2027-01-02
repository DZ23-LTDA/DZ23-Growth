import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";

/** Na tela de entrada: o que fazer quem perdeu o aparelho com a chave de acesso ou com o aplicativo. */
export function LostDeviceHelp() {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2 text-center text-sm">
      <Button type="button" variant="link" className="h-auto p-0 text-sm" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        Perdi meu aparelho
      </Button>
      {open ? (
        <div role="region" aria-label="Perdi meu aparelho" className="space-y-2 rounded-md border p-3 text-left text-muted-foreground">
          <p>Se você tem um código de recuperação, entre com a senha e digite o código na verificação.</p>
          <p>
            Sem código: peça o link em <Link to="/auth/forgot" className="font-medium text-foreground underline">Esqueci minha senha</Link>,
            abra o link que chega no e-mail e toque em Perdi meu aparelho <strong>antes de criar a senha nova</strong>: trocar a senha cancela a recuperação. O dono da empresa pode liberar; se você souber a senha atual, conclui sozinho
            depois de 72 horas. Os donos são avisados.
          </p>
        </div>
      ) : null}
    </div>
  );
}
