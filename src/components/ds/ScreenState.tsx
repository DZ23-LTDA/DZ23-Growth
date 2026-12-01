/**
 * F1-B3 (A07, A21) — estados obrigatórios de tela: carregando, vazio, erro com ação, sem
 * permissão, desatualizado e sem internet. Toda tela que busca dados mostra um destes enquanto
 * não está "ready" (ver `useScreenState`).
 */
import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Clock, Inbox, RotateCcw, ServerCrash, ShieldOff, WifiOff } from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { StateShell, type StateTone } from "@/components/common/states/StateShell";
import type { ScreenKind } from "./useScreenState";

export interface ScreenStateAction {
  label: string;
  onClick?: () => void;
  to?: string;
}

export interface ScreenStateProps {
  kind: ScreenKind;
  title?: string;
  description?: string;
  action?: ScreenStateAction;
  /** Tempo já gasto carregando. Sem ele, o componente conta sozinho a partir da montagem. */
  elapsedMs?: number;
  headingLevel?: "h1" | "h2";
  className?: string;
}

/** A partir daqui o carregamento avisa que está demorando (A07). */
export const SLOW_LOADING_MS = 3_000;

const DEFAULTS: Record<Exclude<ScreenKind, "ready" | "loading">, {
  title: string;
  description: string;
  icon: LucideIcon;
  tone: StateTone;
}> = {
  empty: {
    title: "Nada por aqui ainda",
    description: "Quando houver registros, eles aparecem nesta tela.",
    icon: Inbox,
    tone: "neutral",
  },
  error: {
    title: "Não foi possível carregar",
    description: "Algo deu errado do nosso lado. Tente de novo em instantes.",
    icon: ServerCrash,
    tone: "danger",
  },
  forbidden: {
    title: "Sem permissão para ver esta tela",
    description: "Peça acesso a quem administra a empresa",
    icon: ShieldOff,
    tone: "warning",
  },
  stale: {
    title: "Estes dados podem estar desatualizados",
    description: "A última atualização foi há mais de alguns minutos. Atualize para ver o que mudou.",
    icon: Clock,
    tone: "info",
  },
  offline: {
    title: "Você está sem internet",
    description: "Confira a conexão. A tela volta a carregar quando o sinal voltar.",
    icon: WifiOff,
    tone: "warning",
  },
};

function ActionButton({ action, retry }: { action: ScreenStateAction; retry?: boolean }) {
  const icon = retry ? <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> : null;
  if (action.to) {
    return (
      <Button asChild size="sm">
        <Link to={action.to}>
          {icon}
          {action.label}
        </Link>
      </Button>
    );
  }
  return (
    <Button type="button" size="sm" onClick={action.onClick}>
      {icon}
      {action.label}
    </Button>
  );
}

function useElapsed(enabled: boolean, given: number | undefined): number {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    if (!enabled || given !== undefined) return;
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [enabled, given]);
  return given ?? now - startedAt;
}

function LoadingState({ title, description, elapsedMs, className }: ScreenStateProps) {
  const elapsed = useElapsed(true, elapsedMs);
  const seconds = Math.floor(elapsed / 1000);
  const slow = elapsed >= SLOW_LOADING_MS;
  // F1-FIX1: a região viva (role=status) NÃO fica com aria-busy fixo — isso seguraria o anúncio do
  // "Ainda carregando". Ocupada (aria-busy) é só a área do conteúdo, o esqueleto. O contador de
  // segundos é aria-hidden: o leitor de tela ouve "Ainda carregando…" uma vez, não a cada segundo.
  return (
    <div className={className}>
      <div className="space-y-3" aria-busy="true" aria-hidden="true">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-4 w-2/3" />
      </div>
      <div role="status" aria-live="polite">
        <span className="sr-only">{title ?? "Carregando…"}</span>
        {slow ? (
          <p className="mt-4 text-sm text-muted-foreground">
            {"Ainda carregando… "}
            <span aria-hidden="true">{`(${seconds} s)`}</span>
            {description ? ` ${description}` : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function ScreenState(props: ScreenStateProps) {
  const { kind, title, description, action, headingLevel, className } = props;
  if (kind === "ready") return null;
  if (kind === "loading") return <LoadingState {...props} />;

  const base = DEFAULTS[kind];
  // Erro nunca fica sem saída: sem ação explícita, recarrega a tela.
  const resolvedAction =
    action ??
    (kind === "error" ? { label: "Tentar de novo", onClick: () => window.location.reload() } : undefined);

  return (
    <StateShell
      icon={base.icon}
      tone={base.tone}
      role={kind === "error" ? "alert" : "status"}
      variant={kind === "stale" ? "inline" : "full"}
      headingLevel={headingLevel}
      className={className}
      title={title ?? base.title}
      description={description ?? base.description}
      action={resolvedAction ? <ActionButton action={resolvedAction} retry={kind === "error" && !resolvedAction.to} /> : undefined}
    />
  );
}
