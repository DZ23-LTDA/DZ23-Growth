import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { TeamSecondFactorApiClient, type PendingProtection } from "@/services/team-second-factor.service";

type Pending = PendingProtection["people"][number];

/** Quem da equipe ainda não protegeu a conta. O dono vê o que falta e reenvia o link; só a própria pessoa comprova e cadastra. */
export function PendingProtectionList({ companyId }: { companyId: string }) {
  const zone = useCompanyZone();
  const pending = useQuery({ queryKey: ["team-second-factor", companyId, "people"], queryFn: () => TeamSecondFactorApiClient.people(), retry: false });
  const [sending, setSending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function send(person: Pending) {
    setSending(person.userId);
    setNotice(null);
    try {
      await TeamSecondFactorApiClient.sendEmailProof(person.userId);
      setNotice({ tone: "ok", text: `Pedido registrado. O link vai para ${person.email}; só ${person.name} pode usar.` });
    } catch {
      setNotice({ tone: "error", text: "Não foi possível enviar agora. Tente de novo em instantes." });
      void pending.refetch();
    } finally {
      setSending(null);
    }
  }

  if (pending.isError) {
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p>Não foi possível ver quem falta proteger a conta.</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void pending.refetch()}>Tentar de novo</Button>
      </div>
    );
  }
  if (!pending.data?.people.length) return null;
  const { enforced, canSendEmail, people } = pending.data;
  const waitsEmail = people.some((person) => !person.emailProven);

  const situation = (person: Pending) => {
    if (!enforced) return "Ainda não ativou. Por enquanto é só uma recomendação.";
    if (!person.dueAt) return "Ainda não ativou. O prazo de 7 dias começa quando ela entrar.";
    const date = formatInstant(person.dueAt, zone, "completo");
    return new Date(person.dueAt).getTime() > Date.now() ? `Tem até ${date} para ativar.` : `O prazo acabou em ${date}: ela entra só para ativar.`;
  };

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">Quem ainda não protegeu a conta</h3>
      <ul aria-label="Quem ainda não protegeu a conta" className="divide-y rounded-md border">
        {people.map((person) => (
          <li key={person.userId} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="break-words text-sm font-medium">{person.name}</p>
              <p className="break-words text-xs text-muted-foreground">{person.email}</p>
              <p className="text-sm">{situation(person)}{person.emailProven ? "" : " Antes, falta comprovar o e-mail."}</p>
            </div>
            {person.emailProven || !canSendEmail ? null : (
              <Button type="button" size="sm" variant="outline" disabled={sending !== null} aria-label={`Reenviar comprovação do e-mail de ${person.name}`} onClick={() => void send(person)}>
                {sending === person.userId ? "Enviando..." : "Reenviar comprovação"}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {waitsEmail && !canSendEmail ? <p className="text-sm text-muted-foreground">O envio de e-mail não está funcionando agora. Enquanto isso, quem falta comprovar o e-mail não é bloqueado.</p> : null}
      {notice ? <p role={notice.tone === "ok" ? "status" : "alert"} className={notice.tone === "ok" ? "text-sm" : "text-sm text-destructive"}>{notice.text}</p> : null}
    </div>
  );
}
