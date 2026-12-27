import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useRef, type ReactNode } from "react";

import { DialogOverlay, DialogPortal } from "@/components/ui/dialog";
import { keepOpenForWindowAbove } from "@/components/ui/window-above";
import { cn } from "@/lib/utils";

export interface CrmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  className?: string;
}

/**
 * F2-G10 — diálogo central do funil (perda e orçamento). Monta o conteúdo do Radix aqui para o
 * botão de fechar falar português ("Fechar") e devolver o foco a quem abriu, como o `SidePanel`.
 * Em telefone ocupa a largura (menos a margem) e rola por dentro.
 */
export function CrmDialog({ open, onOpenChange, title, description, children, footer, className }: CrmDialogProps) {
  const returnFocusRef = useRef<HTMLElement | null>(null);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
          onInteractOutside={keepOpenForWindowAbove}
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            returnFocusRef.current = active instanceof HTMLElement ? active : null;
          }}
          onCloseAutoFocus={(event) => {
            const target = returnFocusRef.current;
            returnFocusRef.current = null;
            if (target && target.isConnected) {
              event.preventDefault();
              target.focus();
            }
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg border border-border bg-background shadow-lg data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 motion-reduce:animate-none",
            className,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border p-4">
            <div className="min-w-0 space-y-1">
              <DialogPrimitive.Title className="text-lg font-semibold text-foreground">{title}</DialogPrimitive.Title>
              {description ? <div className="text-sm text-muted-foreground">{description}</div> : null}
            </div>
            <DialogPrimitive.Close className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <X className="size-4" aria-hidden="true" />
              <span className="sr-only">Fechar</span>
            </DialogPrimitive.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">{children}</div>
          <div className="flex flex-col-reverse gap-2 border-t border-border p-4 sm:flex-row sm:justify-end">{footer}</div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  );
}
