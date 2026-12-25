import { useId, useState } from "react";
import { CheckCircle2, Circle, RotateCcw, X } from "lucide-react";
import { Link } from "react-router";

import { missionCatalogEntry, missionHref, type MissionId, type MissionView } from "@/app/modules/missions";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";

import { DemoDataBanner } from "./DemoDataBanner";
import { useDemoData, useDemoDataAction } from "./useDemoData";
import { useMissionAction, useMissions } from "./useMissions";

export interface MissionsPanelProps {
  /**
   * Em "Configurações > Primeiros passos" o painel aparece mesmo com tudo feito ou dispensado,
   * para trazer de volta o que foi dispensado. No Início ele some nesse caso.
   */
  showWhenComplete?: boolean;
}

/**
 * Painel de missões de primeiro uso (F1-F2). Mostra o progresso real calculado no servidor;
 * cada missão diz por que importa e leva ao formulário certo. Nada aqui trava a exploração (A20):
 * é só um atalho, e toda missão pode ser dispensada.
 */
export function MissionsPanel({ showWhenComplete = false }: MissionsPanelProps) {
  const titleId = useId();
  const missions = useMissions();
  const action = useMissionAction();
  // F1-D3 (a pedido): dispensar e trazer de volta exigem settings.edit (o servidor já devolve 403).
  const canManage = useAccess().can("settings", "edit");
  const [showDismissed, setShowDismissed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  if (missions.isPending) {
    return (
      <section aria-busy="true" aria-label="Primeiros passos" className="rounded-lg border bg-card p-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-3 h-2 w-full" />
      </section>
    );
  }

  if (missions.isError) {
    return (
      <section aria-labelledby={titleId} className="rounded-lg border bg-card p-4">
        <h2 id={titleId} className="text-base font-semibold">Primeiros passos</h2>
        <p className="mt-1 text-sm text-muted-foreground">Não foi possível carregar seus primeiros passos agora. O resto do sistema continua funcionando.</p>
        <Button type="button" variant="outline" size="sm" className="mt-3 gap-2" onClick={() => void missions.refetch()}>
          <RotateCcw className="h-4 w-4" aria-hidden="true" /> Tentar de novo
        </Button>
      </section>
    );
  }

  const { missions: items, done, total } = missions.data;
  const complete = total === 0 || done === total;
  // Sem missões a mostrar, a faixa de demonstração (F1-F3) continua no Início enquanto houver demonstração.
  if (complete && !showWhenComplete) return <DemoDataBanner />;

  // J2-D14: o servidor só manda o que a pessoa pode fazer; quem não pode nenhuma não vê "0 de 0" nem "Tudo pronto".
  if (items.length === 0) {
    return (
      <div className="space-y-3">
        <DemoDataBanner />
        <section aria-labelledby={titleId} className="rounded-lg border bg-card p-4">
          <h2 id={titleId} className="text-base font-semibold">Primeiros passos</h2>
          <p className="mt-1 text-sm text-muted-foreground">Os primeiros passos da empresa ficam com quem pode cadastrar e configurar. O seu perfil não tem nenhum para fazer.</p>
        </section>
      </div>
    );
  }

  // F1-FIX7 item 8: missão que esta versão do app não conhece é ignorada (nunca quebra a tela).
  const known = items.filter((mission) => missionCatalogEntry(mission.id) !== null);
  const active = known.filter((mission) => mission.status !== "dispensada");
  const dismissed = known.filter((mission) => mission.status === "dispensada");

  const run = (id: MissionId, kind: "dismiss" | "restore") => {
    setFailure(null);
    action.mutate({ id, action: kind }, {
      onError: () => setFailure(kind === "dismiss"
        ? "Não foi possível dispensar a missão. Verifique a conexão e tente de novo."
        : "Não foi possível trazer a missão de volta. Verifique a conexão e tente de novo."),
    });
  };

  const percent = total === 0 ? 100 : Math.round((done / total) * 100);

  return (
    <div className="space-y-3">
      <DemoDataBanner />
      <section aria-labelledby={titleId} className="rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id={titleId} className="text-base font-semibold">Primeiros passos</h2>
          {total > 0 && <span className="text-sm text-muted-foreground">{`${done} de ${total}`}</span>}
        </div>
        {total > 0 && <div
          role="progressbar"
          aria-label="Progresso dos primeiros passos"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={done}
          aria-valuetext={`${done} de ${total} concluídas`}
          className="mt-3 h-2 w-full overflow-hidden rounded-full bg-primary/20"
        >
          <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
        </div>}

        {complete && <p className="mt-3 text-sm">{total === 0 ? "Todos os primeiros passos foram dispensados." : "Tudo pronto! Você concluiu os primeiros passos."}</p>}

        {failure && <p role="alert" className="mt-3 text-sm text-destructive">{failure}</p>}

        {active.length > 0 && (
          <ul className="mt-4 space-y-3" aria-label="Missões">
            {active.map((mission) => (
              <MissionItem key={mission.id} mission={mission} busy={action.isPending} onDismiss={canManage ? () => run(mission.id, "dismiss") : undefined} />
            ))}
          </ul>
        )}

        {dismissed.length > 0 && (
          <div className="mt-4">
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-0"
              aria-expanded={showDismissed}
              onClick={() => setShowDismissed((value) => !value)}
            >
              {showDismissed ? "Esconder" : "Mostrar"} dispensadas ({dismissed.length})
            </Button>
            {showDismissed && (
              <ul className="mt-2 space-y-2" aria-label="Missões dispensadas">
                {dismissed.map((mission) => {
                  const entry = missionCatalogEntry(mission.id);
                  if (!entry) return null;
                  return (
                    <li key={mission.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                      <span>{entry.title}</span>
                      {canManage && <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={action.isPending}
                        aria-label={`Trazer de volta: ${entry.title}`}
                        onClick={() => run(mission.id, "restore")}
                      >
                        Trazer de volta
                      </Button>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
        <DemoDataOffer />
      </section>
    </div>
  );
}

/**
 * "Ver com dados de exemplo" (F1-F3): só para quem pode (settings.edit) e só sem demonstração
 * carregada. Os registros ganham o selo "Demonstração" e saem todos com "Remover demonstração".
 */
function DemoDataOffer() {
  const status = useDemoData();
  const action = useDemoDataAction();
  const [failure, setFailure] = useState<string | null>(null);
  if (!status.data || status.data.loaded || !status.data.canManage) return null;

  const load = () => {
    setFailure(null);
    action.mutate("load", {
      onError: () => setFailure("Não foi possível carregar os dados de exemplo. Verifique a conexão e tente de novo."),
    });
  };

  return (
    <div className="mt-4 border-t pt-3">
      <p className="text-sm text-muted-foreground">
        Quer ver o sistema funcionando antes de cadastrar os seus? Os exemplos ficam marcados e saem com um clique.
      </p>
      <Button type="button" variant="outline" size="sm" className="mt-2" disabled={action.isPending} onClick={load}>
        Ver com dados de exemplo
      </Button>
      {failure && <p role="alert" className="mt-2 text-sm text-destructive">{failure}</p>}
    </div>
  );
}

/** Sem `onDismiss` (quem não tem settings.edit), o botão "Dispensar" não aparece. */
function MissionItem({ mission, busy, onDismiss }: { mission: MissionView; busy: boolean; onDismiss?: (() => void) | undefined }) {
  const entry = missionCatalogEntry(mission.id);
  if (!entry) return null;
  const done = mission.status === "feita";
  return (
    <li className="flex gap-3">
      {done
        ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        : <Circle className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {entry.title}
          {done && <span className="ml-2 text-xs font-normal text-muted-foreground">Feito</span>}
        </p>
        <p className="text-sm text-muted-foreground">{entry.why}</p>
        {!done && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button asChild size="sm">
              <Link to={missionHref(mission.id)}>{entry.actionLabel}</Link>
            </Button>
            {onDismiss && <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-1"
              disabled={busy}
              aria-label={`Dispensar: ${entry.title}`}
              onClick={onDismiss}
            >
              <X className="h-4 w-4" aria-hidden="true" /> Dispensar
            </Button>}
          </div>
        )}
      </div>
    </li>
  );
}
