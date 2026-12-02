import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { buttonVariants } from "@/components/ui/button.variants";

/**
 * F2-J1: Esc que o Radix já tratou neste aviso (ele fecha pelo `onOpenChange`). Os demais Esc com o
 * foco no aviso fecham pelo `onKeyDown`: acontece quando o painel lateral por baixo se registra de
 * novo como camada de cima e o Radix deixa de entregar o Esc ao aviso (no Chromium, ~metade das vezes).
 */
const escHandledByRadix = new WeakSet<Event>();

export interface DiscardChangesDialogProps {
  open: boolean;
  /** "Continuar editando", Esc ou clique fora: mantém o formulário como está. */
  onKeepEditing: () => void;
  /** "Descartar": perde o que não foi salvo e segue com o fechamento/navegação. */
  onDiscard: () => void;
  title?: string;
  description?: string;
}

/**
 * Pergunta única do sistema ao fechar um formulário com mudança não salva (F1-H1).
 * Só aparece quando há mudança de fato (quem decide é `useDraftForm().isDirty`).
 * O Radix AlertDialog põe o foco inicial no botão de cancelar, que aqui é "Continuar editando":
 * apertar Enter por reflexo nunca apaga nada.
 */
export function DiscardChangesDialog({
  open,
  onKeepEditing,
  onDiscard,
  title = "Descartar edições?",
  description = "O que você preencheu e ainda não salvou será perdido.",
}: DiscardChangesDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onKeepEditing(); }}>
      <AlertDialogContent
        onEscapeKeyDown={(event) => {
          if (!event.defaultPrevented) escHandledByRadix.add(event);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || escHandledByRadix.has(event.nativeEvent)) return;
          event.preventDefault();
          onKeepEditing();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Continuar editando</AlertDialogCancel>
          <AlertDialogAction
            className={buttonVariants({ variant: "destructive" })}
            onClick={(event) => {
              event.preventDefault();
              onDiscard();
            }}
          >
            Descartar
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
