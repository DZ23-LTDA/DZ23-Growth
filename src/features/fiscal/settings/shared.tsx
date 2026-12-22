import { useEffect, useRef, type ReactNode } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { fiscalErrorInfo } from "../api";

/** Estabelecimento que a seção configura (a página escolhe; a seção só precisa do id e do nome). */
export interface SectionEstablishment {
  id: string;
  name: string;
  /** `false` = filial. Ausente = a página não informou (a seção não decide nada por isso). */
  isHeadOffice?: boolean;
  /**
   * Fuso do estabelecimento (IANA). O dia fiscal é o dele (o servidor confere a data por ele). Seções que sugerem "hoje" (regime,
   * emissor) leem o dia daqui; sem o fuso a seção avisa e não sugere dia nenhum.
   */
  timeZone?: string | null;
}

export interface SettingsSectionProps {
  /** Âncora da seção (o passo a passo e os avisos da lista de notas apontam para ela). */
  id: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
}

/** Cartão de uma seção das Configurações fiscais: título (h2) ligado à região, para leitor de tela e para os links internos. */
export function SettingsSection({ id, title, description, children }: SettingsSectionProps) {
  return (
    <section id={id} aria-labelledby={`${id}-titulo`} className="scroll-mt-20 space-y-4 rounded-lg border border-border bg-card p-4 sm:p-5">
      <div className="space-y-1">
        <h2 id={`${id}-titulo`} className="text-lg font-semibold text-foreground">{title}</h2>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

export function SectionLoading({ title }: { title: string }) {
  return <ScreenState kind="loading" title={title} />;
}

/** Erro de leitura com a próxima ação: 403 vira "sem permissão"; o resto mostra a causa do servidor e Tentar de novo. */
export function SectionProblem({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const info = fiscalErrorInfo(error);
  if (info.forbidden) {
    return <ScreenState kind="forbidden" title="Sem permissão para ver esta parte" description="O seu perfil de acesso não inclui as configurações fiscais. Peça acesso a quem administra a empresa." />;
  }
  return <ScreenState kind="error" title="Não foi possível carregar" description={info.message} action={{ label: "Tentar de novo", onClick: onRetry }} />;
}

/** Confirmação de uma ação concluída (leitor de tela anuncia). */
export function SuccessNote({ children }: { children: ReactNode }) {
  return <p role="status" className="rounded-md border border-success/40 bg-success/10 p-3 text-sm">{children}</p>;
}

/** Problema de uma ação: leva o foco para a mensagem (teclado e leitor de tela) e diz o que fazer. */
export function ProblemNote({ children, focusKey = 0 }: { children: ReactNode; /** Muda a cada problema novo: leva o foco de novo mesmo com a mesma mensagem. */ focusKey?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [focusKey]);
  return (
    <div ref={ref} role="alert" tabIndex={-1} className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {children}
    </div>
  );
}

/** Texto padrão da pessoa sem a ação de edição ou de aprovação (a tela mostra, o servidor confere de novo). */
export function ReadOnlyNote({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground">{children}</p>;
}
