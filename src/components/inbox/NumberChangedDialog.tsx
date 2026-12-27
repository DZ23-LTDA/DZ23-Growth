import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";
import { useCompanyZone } from "@/contexts/company-zone";
import { ApiError } from "@/lib/api";
import { formatInstant } from "@/lib/instante";
import type { NumberChangeResult } from "@/services/inbox-api-client";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";

interface Props { thread: InboxThread; open: boolean; onOpenChange: (open: boolean) => void }

/** O que a separação não alcança (seg13-sofia-dono-atual, "o que continua aparecendo"). */
const OLD_NAME_NOTICE = "A equipe ainda pode ver o nome antigo, também nas respostas da Sofia à equipe: na ficha dele, em texto escrito à mão e em conversa do site ou da API.";

/** SEG-13: a equipe diz que o número mudou de dono, e o histórico do dono anterior fica separado de quem usa o número hoje. */
export function NumberChangedDialog({ thread, open, onOpenChange }: Props) {
  const numberChanged = useInboxStore((state) => state.numberChanged);
  const companyZone = useCompanyZone();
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
                A próxima mensagem deste número abre uma conversa nova. A Sofia deixa de usar as conversas, as tarefas e as lembranças que foram separadas. {OLD_NAME_NOTICE}
                {result.undoUntil ? ` Se foi engano, abra a conversa antiga e desfaça até ${formatInstant(result.undoUntil, companyZone)}.` : ""}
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
                Use quando outra pessoa passou a usar este número. Faça isso antes de cadastrar a pessoa nova.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="text-sm">
              <p className="font-medium">O que muda</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
                <li>Todas as conversas deste número são encerradas e ficam só como histórico.</li>
                <li>A próxima mensagem abre uma conversa nova, sem as mensagens do dono anterior. A Sofia também deixa de usar o que foi separado.</li>
                <li>{OLD_NAME_NOTICE}</li>
                <li>Mensagens que ainda não saíram são canceladas.</li>
                <li>Se houver processo ou pedido de dados do dono anterior, as conversas antigas continuam sendo encontradas pelo número.</li>
                <li>Quem aprova recebe um aviso. Dá para desfazer em 30 dias.</li>
              </ul>
            </div>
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

/** A conversa que ficou só como histórico; quem edita conversas pode desfazer a troca em até 30 dias. */
export function NumberChangedNotice({ threadId, canUndo }: { threadId: string; canUndo: boolean }) {
  const undoNumberChange = useInboxStore((state) => state.undoNumberChange);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);

  const undo = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await undoNumberChange(threadId);
      setAsking(false);
      toast.success("Troca desfeita: as conversas voltaram para o número.");
    } catch (error) {
      toast.error(ApiError.from(error).message || "Não foi possível desfazer a troca.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t border-border p-3 text-sm text-muted-foreground">
      <p role="status">O número desta conversa mudou de dono. Ela fica só como histórico. Para falar com quem usa o número hoje, abra uma conversa nova.</p>
      {canUndo && <Button size="sm" variant="outline" className="mt-2" onClick={() => setAsking(true)}>Foi engano: desfazer</Button>}
      <AlertDialog open={asking} onOpenChange={(next) => { if (!saving) setAsking(next); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Desfazer a troca de dono?</AlertDialogTitle>
            <AlertDialogDescription>
              Todas as conversas que foram separadas voltam para este número, e a Sofia volta a usar o que foi separado. Mensagem nova que chegou por ele se junta ao mesmo contato.
              Mensagem cancelada na troca não é enviada. Vale até 30 dias depois da troca.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>Cancelar</AlertDialogCancel>
            <Button disabled={saving} onClick={() => void undo()}>{saving ? "Desfazendo..." : "Sim, desfazer"}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
