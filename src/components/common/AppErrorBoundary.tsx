import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, Home, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { logError } from "@/lib/logger";

interface Props {
  children: ReactNode;
  /** Optional label to identify which subtree failed (e.g. route path). */
  scope?: string;
}

interface State {
  error: Error | null;
  attempt: number;
}

export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: Error): State {
    return { error, attempt: 0 };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    logError(this.props.scope ?? "render", error, info.componentStack);
  }

  private handleRetry = () =>
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  private handleHome = () => {
    this.setState({ error: null, attempt: 0 });
    if (typeof window !== "undefined") window.location.assign("/dashboard");
  };

  private handleResetData = () => {
    if (typeof window === "undefined") return;
    try {
      const keep = new Set(["dz23.auth", "dz23.settings"]);
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && !keep.has(k)) toRemove.push(k);
      }
      toRemove.forEach((k) => localStorage.removeItem(k));
    } catch (err) {
      logError("AppErrorBoundary.resetData", err);
    }
    window.location.assign("/dashboard");
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex min-h-[60vh] items-center justify-center p-6">
        <div className="sofia-surface w-full max-w-lg p-6 text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">Algo deu errado</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Encontramos um problema ao carregar esta página. Você pode tentar novamente,
            limpar os dados locais ou voltar ao início.
          </p>

          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Button onClick={this.handleRetry} className="gap-2">
              <RotateCcw className="h-4 w-4" /> Tentar novamente
            </Button>
            <Button variant="outline" onClick={this.handleHome} className="gap-2">
              <Home className="h-4 w-4" /> Voltar ao início
            </Button>
            <Button variant="ghost" onClick={this.handleResetData} className="gap-2">
              <Trash2 className="h-4 w-4" /> Limpar dados locais
            </Button>
          </div>

          <details className="mt-5 rounded-md border border-border bg-muted/40 p-3 text-left text-xs" open>
            <summary className="cursor-pointer font-medium">Detalhes técnicos</summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
              {error.name}: {error.message}
              {"\n\n"}
              {error.stack}
            </pre>
          </details>
        </div>
      </div>
    );
  }
}
