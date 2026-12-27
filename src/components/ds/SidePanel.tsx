import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useRef, type ReactNode } from "react";

import { Sheet, SheetOverlay, SheetPortal } from "@/components/ui/sheet";
import { keepOpenForWindowAbove } from "@/components/ui/window-above";

export interface SidePanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  /**
   * F2-J1: id do campo que recebe o foco ao abrir (o campo principal do formulário). Sem ele, o
   * Radix foca o primeiro elemento focável do painel.
   */
  initialFocusId?: string;
}

/**
 * Painel lateral do design system (F1-B2): diálogo à direita, tela cheia abaixo de 640 px.
 * Usa o `Sheet` (Radix Dialog) de `components/ui`, mas monta o conteúdo aqui para o botão de
 * fechar falar português ("Fechar"). O Radix prende o foco dentro do painel.
 *
 * Devolução de foco: o painel é controlado (`open`) e o gatilho é um botão qualquer da página, não um
 * `Dialog.Trigger`. Nesse caso o Radix tenta focar o `Trigger` (inexistente) e o foco se perde no
 * `body`. Por isso o elemento focado no momento da abertura é guardado e recebe o foco de volta.
 */
export function SidePanel({ open, onOpenChange, title, children, footer, initialFocusId }: SidePanelProps) {
  const returnFocusRef = useRef<HTMLElement | null>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPortal>
        <SheetOverlay />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            const active = document.activeElement;
            returnFocusRef.current = active instanceof HTMLElement ? active : null;
            const target = initialFocusId ? document.getElementById(initialFocusId) : null;
            if (target) {
              event.preventDefault();
              target.focus();
            }
          }}
          onInteractOutside={keepOpenForWindowAbove}
          onEscapeKeyDown={(event) => {
            // F2-J1: Esc dado num aviso aberto por cima ("Descartar edições?") é do aviso, não do painel.
            const target = event.target;
            if (target instanceof Element && target.closest('[role="alertdialog"]')) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            const target = returnFocusRef.current;
            returnFocusRef.current = null;
            if (target && target.isConnected) {
              event.preventDefault();
              target.focus();
            }
          }}
          className="fixed inset-y-0 right-0 z-50 flex h-full w-full flex-col border-l border-border bg-background shadow-lg sm:max-w-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right"
        >
          <div className="flex items-start justify-between gap-4 border-b border-border p-4">
            <DialogPrimitive.Title className="text-lg font-semibold text-foreground">
              {title}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground hover:bg-muted">
              <X className="size-4" aria-hidden="true" />
              <span className="sr-only">Fechar</span>
            </DialogPrimitive.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">{children}</div>
          {footer ? (
            <div className="flex flex-col-reverse gap-2 border-t border-border p-4 sm:flex-row sm:justify-end">
              {footer}
            </div>
          ) : null}
        </DialogPrimitive.Content>
      </SheetPortal>
    </Sheet>
  );
}
