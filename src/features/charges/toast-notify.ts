import { toast } from "sonner";

import type { Notify } from "./CopyField";

/** Aviso padrão do app autenticado (toast). A página pública não tem toast: passa o próprio aviso na tela. */
export const toastNotify: Notify = (message, tone) => {
  if (tone === "success") toast.success(message);
  else toast.error(message);
};
