import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";
import { ApiError } from "@/lib/api";
import type { NumberChangeResult } from "@/services/inbox-api-client";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";

interface Props { thread: InboxThread; open: boolean; onOpenChange: (open: boolean) => void }

/** SEG-13: a equipe diz que o número mudou de dono, e o histórico do dono anterior fica separado de quem usa o número hoje. */
export function NumberChangedDialog({ thread, open, onOpenChange }: Props) {
  const numberChanged = useInboxStore((state) => state.numberChanged);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<NumberChangeResult | null>(null);

  const confirm = async () => {
    if (saving) return;
    setSaving(true);
    try {
      setResult(await numberChanged(thread.id));
    } catch (error) {
      toast.error(ApiError.from(error).message || "Não foi possível separar as conversas deste número.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next); }}>
      <AlertDialogContent>
        {result ? (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Pronto: o histórico foi separado</AlertDialogTitle>
              <AlertDialogDescription>
                A próxima mensagem deste número abre uma conversa nova. A Sofia não usa mais o nome nem as mensagens do dono anterior.
                {result.unsentMessages > 0 ? ` ${result.unsentMessages === 1 ? "Uma mensagem que ainda não tinha saído foi cancelada." : `${result.unsentMessages} mensagens que ainda não tinham saído foram canceladas.`}` : ""}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {result.partiesWithNumber > 0 && (
              <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                <p>Falta uma coisa: o número ainda está no cadastro do dono anterior. Tire de lá, senão cobranças e avisos continuam indo para esse número.</p>
                {result.parties?.length ? (
                  <ul className="mt-2 list-disc pl-5">
                    {result.parties.map((party) => (
                      <li key={party.id}><Link className="underline" to={`/dashboard/contatos?${new URLSearchParams({ [RECORD_PARAM]: party.id }).toString()}`}>{party.name}</Link></li>
                    ))}
                  </ul>
                ) : <p className="mt-2">Peça a quem cuida dos cadastros.</p>}
              </div>
            )}
            <AlertDialogFooter><Button onClick={() => onOpenChange(false)}>Entendi</Button></AlertDialogFooter>
          </>
        ) : (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>O número de {thread.customer} mudou de dono?</AlertDialogTitle>
              <AlertDialogDescription>
                Use quando outra pessoa passou a usar este número. As conversas de antes ficam guardadas só como histórico, e a próxima mensagem abre uma
                conversa nova, sem nada do dono anterior. Vale para todas as conversas deste número e não dá para desfazer. Faça isso antes de cadastrar a pessoa nova.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={saving}>Cancelar</AlertDialogCancel>
              <Button disabled={saving} onClick={() => void confirm()}>{saving ? "Separando..." : "Sim, mudou de dono"}</Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
