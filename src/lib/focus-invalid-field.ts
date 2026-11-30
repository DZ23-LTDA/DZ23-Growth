import { toast } from "sonner";

/**
 * A long form that rejects a submission has to say *where*.
 *
 * Validation used to raise only a toast in the corner. On the client form —
 * fifteen fields, scrollable — the message said "Nome é obrigatório" while the
 * dialog stayed scrolled at "Endereço fiscal", with the offending field
 * off-screen, unmarked and unfocused. The reader had the diagnosis and no way to
 * find the patient.
 */
export function rejeitarCampo(campo: HTMLElement | null | undefined, mensagem: string): false {
  toast.error(mensagem);

  if (campo) {
    campo.setAttribute("aria-invalid", "true");
    // Bring it into view before focusing: focus alone jumps without context in
    // a scrollable dialog.
    campo.scrollIntoView({ block: "center", behavior: "smooth" });
    campo.focus({ preventScroll: true });
  }

  return false;
}

/** Clears the marker once the field is edited, so it does not stay red forever. */
export function limparInvalido(campo: HTMLElement | null | undefined): void {
  campo?.removeAttribute("aria-invalid");
}
