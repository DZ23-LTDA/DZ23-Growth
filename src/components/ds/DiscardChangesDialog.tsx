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
      <AlertDialogContent>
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
