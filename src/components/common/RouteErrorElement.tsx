import { isRouteErrorResponse, useNavigate, useRouteError } from "react-router";
import { AlertTriangle, Home, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { logError } from "@/lib/logger";

export function RouteErrorElement() {
  const error = useRouteError();
  const navigate = useNavigate();
  const message = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : "Erro desconhecido";

  logError("router", error);

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="sofia-surface w-full max-w-lg p-6 text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <h1 className="text-xl font-semibold tracking-tight">Algo deu errado</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Não foi possível carregar esta página.
        </p>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <Button onClick={() => navigate(0)} className="gap-2">
            <RotateCcw className="h-4 w-4" /> Tentar novamente
          </Button>
          <Button variant="outline" onClick={() => navigate("/dashboard")} className="gap-2">
            <Home className="h-4 w-4" /> Voltar ao início
          </Button>
        </div>
        {import.meta.env.DEV && (
          <details className="mt-5 rounded-md border border-border bg-muted/40 p-3 text-left text-xs">
            <summary className="cursor-pointer font-medium">Detalhes técnicos</summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
              {message}
              {error instanceof Error && error.stack ? `\n\n${error.stack}` : ""}
            </pre>
          </details>
        )}
      </div>
    </div>
  );
}
