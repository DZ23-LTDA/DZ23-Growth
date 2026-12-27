import { ShieldAlert } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDateBR } from "@/features/parties/format";

import { ANONYMIZATION_ERASED_ITEMS, ERASE_PENDING_TEXT, doubtsText, privacyErrorMessage, type AnonymizationResult, type SubjectRequest } from "./api";
import { useAnonymizeParty } from "./hooks";

export interface AnonymizeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  party: { id: string; name: string };
  /** Pedido em aberto de anonimização ou eliminação (o servidor confere de novo). */
  request: Pick<SubjectRequest, "id" | "protocol">;
  onDone?: (result: AnonymizationResult) => void;
}

/**
 * F2-H4 — confirmação forte da anonimização (irreversível). Mostra o que sai e o que a lei manda
 * guardar (LGPD art. 16, I: guarda fiscal e contábil de 5 anos) e só libera o botão depois que a
 * pessoa digita o protocolo do pedido exatamente. Um envio por vez; a recusa do servidor (título em
 * aberto, contrato recorrente ativo com os números — F2-FIX12 —, pedido errado) aparece aqui, sem fechar.
 */
export function AnonymizeDialog({ open, onOpenChange, party, request, onDone }: AnonymizeDialogProps) {
  const companyZone = useCompanyZone();
  const inputId = useId();
  const helpId = `${inputId}-ajuda`;
  const erasedId = `${inputId}-apagado`;
  const keptId = `${inputId}-guardado`;
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AnonymizationResult | null>(null);
  const sending = useRef(false);
  // O nome some depois de anonimizar (a ficha é relida): o título mantém o nome de quando abriu.
  const [name] = useState(party.name);
  const anonymize = useAnonymizeParty();
  const matches = typed.trim() === request.protocol;

  const reset = () => {
    setTyped("");
    setError(null);
    setResult(null);
  };

  const submit = () => {
    if (!matches || sending.current || result) return;
    sending.current = true;
    setError(null);
    anonymize.mutate(
      { partyId: party.id, requestId: request.id },
      {
        onSuccess: (data) => {
          setResult(data);
          if (data.request?.legalHold) toast.warning("Nada foi apagado: o pedido está aguardando", { description: "Há processo aberto ligado a esta pessoa." });
          else if (data.request?.erasePending) toast.warning("Cadastro anonimizado, pedido incompleto", { description: ERASE_PENDING_TEXT });
          else if (data.request?.pendingDoubts) toast.warning("Cadastro anonimizado; falta a sua decisão", { description: `${doubtsText(data.request.pendingDoubts)}.` });
          else toast.success("Cadastro anonimizado", { description: `Pedido ${request.protocol} concluído.` });
          onDone?.(data);
        },
        onError: (failure) => setError(privacyErrorMessage(failure, "Não foi possível anonimizar agora. Tente de novo em instantes.")),
        onSettled: () => { sending.current = false; },
      },
    );
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && anonymize.isPending) return;
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>Anonimizar {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Pedido {request.protocol}. Esta ação não pode ser desfeita: os dados pessoais saem do sistema para sempre.
          </AlertDialogDescription>
        </AlertDialogHeader>

        {result?.request?.legalHold ? (
          <div role="status" className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            <p className="font-medium">Nada foi apagado. O pedido está aguardando.</p>
            <p>Há processo aberto ligado a esta pessoa, e os dados precisam ficar guardados até ele acabar. No pedido estão o motivo e a resposta pronta para o titular.</p>
          </div>
        ) : result ? (
          <div role="status" className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            <p className="font-medium">Pronto. O cadastro agora aparece como “{result.party.name}”.</p>
            {result.party.retentionUntil ? (
              <p>O mínimo que a lei manda guardar fica nas vendas e títulos até {formatDateBR(result.party.retentionUntil, companyZone)}.</p>
            ) : (
              <p>Não havia vendas nem títulos: nada precisou ser guardado.</p>
            )}
            {result.request?.erasePending ? <p>{ERASE_PENDING_TEXT}</p> : null}
            {result.request?.pendingDoubts ? <p>{doubtsText(result.request.pendingDoubts)}. Feche esta janela e decida um por um na lista do pedido; ele só termina depois disso.</p> : null}
            {result.erased.length > 0 ? <p>Apagado: {result.erased.join(", ")}.</p> : null}
          </div>
        ) : (
          <div className="space-y-3 text-sm text-foreground">
            <div className="space-y-1">
              <p id={erasedId} className="font-medium">O que será apagado</p>
              <ul aria-labelledby={erasedId} className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                {ANONYMIZATION_ERASED_ITEMS.map((item) => <li key={item}>{item}</li>)}
              </ul>
              <p className="text-muted-foreground">O nome passa a ser “Titular anonimizado {request.protocol}” nas telas e na busca.</p>
            </div>
            <div className="space-y-1">
              <p id={keptId} className="font-medium">O que a lei manda guardar</p>
              <ul aria-labelledby={keptId} className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                <li>Nome e documento ligados às vendas, pedidos e contas a receber, por 5 anos (guarda fiscal e contábil, LGPD art. 16, I).</li>
                <li>O registro deste pedido e a trilha de auditoria, sem os dados pessoais.</li>
              </ul>
              <p className="text-muted-foreground">As conversas da Caixa de entrada e da Sofia são procuradas pelos telefones do cadastro. Conversa que pode ser de outra pessoa não é apagada na hora: ela entra numa lista no pedido, e você decide uma por uma. O pedido só termina quando a lista acabar, e a resposta ao titular diz quantas saíram, quantas ficaram e o que não foi procurado.</p>
              <p className="text-muted-foreground">Pessoa de outro país: confira antes se o telefone da ficha começa com + e o código do país. Sem o +, um número igual a um telefone brasileiro é lido como brasileiro, e a conversa dele é apagada.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={inputId}>Digite o protocolo {request.protocol} para confirmar</Label>
              <Input
                id={inputId}
                value={typed}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={helpId}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); submit(); } }}
              />
              <p id={helpId} className="text-xs text-muted-foreground">Igual ao protocolo, com letras maiúsculas e traços.</p>
            </div>
            {error ? (
              <div role="alert" className="flex gap-2 rounded-md border border-danger/40 bg-danger/10 p-3 text-foreground">
                <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <p>{error}</p>
              </div>
            ) : null}
          </div>
        )}

        <AlertDialogFooter>
          {result ? (
            <Button type="button" onClick={() => { reset(); onOpenChange(false); }}>Fechar</Button>
          ) : (
            <>
              <AlertDialogCancel disabled={anonymize.isPending}>Cancelar</AlertDialogCancel>
              <Button type="button" variant="destructive" disabled={!matches || anonymize.isPending} onClick={submit}>
                {anonymize.isPending ? "Anonimizando…" : "Anonimizar definitivamente"}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
