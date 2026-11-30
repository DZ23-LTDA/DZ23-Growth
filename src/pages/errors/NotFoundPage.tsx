import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { Compass, ArrowLeft } from "lucide-react";

import { SofiaMascot } from "@/components/sofia/SofiaMascot";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";

/**
 * A tela que faltava.
 *
 * A rota curinga levava para `/dashboard`, e um visitante não autenticado caía
 * no formulário de login. Quem errava o endereço, ou chegava por um link antigo
 * de busca, via uma tela de acesso sem entender o que tinha acontecido — e o
 * buscador via a mesma coisa, com HTTP 200.
 *
 * Aqui o destino depende de quem chegou: quem está dentro volta ao painel, quem
 * está fora volta ao site. Nos dois casos a página diz o que houve.
 */
export function NotFoundPage() {
  const { pathname } = useLocation();
  const { isAuthenticated } = useAuth();
  // O endereço só aparece depois que a página assume no navegador. Esta tela é
  // pré-renderizada no build, e imprimir o caminho ali gravaria no HTML servido
  // a todo mundo a URL falsa usada para gerá-la.
  const [hidratado, setHidratado] = useState(false);
  useEffect(() => {
    setHidratado(true);
    document.title = "Página não encontrada — DZ23";
  }, []);
  const destino = isAuthenticated ? "/dashboard" : "/";
  const rotuloDestino = isAuthenticated ? "Voltar ao painel" : "Ir para a página inicial";

  return (
    <main className="mx-auto flex min-h-[70vh] max-w-2xl flex-col items-center justify-center gap-6 px-4 py-16 text-center">
      <div className="rounded-full bg-muted p-4 text-muted-foreground ring-1 ring-border">
        <Compass className="h-8 w-8" aria-hidden="true" />
      </div>

      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Esta página não existe</h1>
        <p className="mx-auto max-w-md text-sm text-muted-foreground">
          {hidratado ? (
            <>
              O endereço <code className="rounded bg-muted px-1.5 py-0.5 break-all">{pathname}</code> não
              corresponde a nenhuma página do DZ23.{" "}
            </>
          ) : (
            <>Este endereço não corresponde a nenhuma página do DZ23. </>
          )}
          Pode ter sido digitado errado, ou o link que você seguiu está desatualizado.
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-3">
        <Button asChild>
          <Link to={destino}>
            <ArrowLeft className="mr-2 h-4 w-4" aria-hidden="true" /> {rotuloDestino}
          </Link>
        </Button>
        {!isAuthenticated ? (
          <>
            <Button asChild variant="outline">
              <Link to="/pricing">Ver planos</Link>
            </Button>
            <Button asChild variant="ghost">
              <Link to="/auth/login">Entrar na minha conta</Link>
            </Button>
          </>
        ) : null}
      </div>

      <div className="flex items-center gap-3">
        <SofiaMascot variant="icon" state="idle" size="sm" animated />
        <span className="text-xs text-muted-foreground">
          Sofia: se você procurava algo específico, comece pela página inicial.
        </span>
      </div>
    </main>
  );
}

export default NotFoundPage;
