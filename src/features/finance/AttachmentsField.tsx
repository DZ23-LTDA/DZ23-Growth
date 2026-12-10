import { useId, useRef } from "react";
import { toast } from "sonner";
import { Download, Paperclip, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";

import { downloadAttachment, financeErrorInfo, type TitleAttachment } from "./api";
import { useDeleteAttachment, useUploadAttachment } from "./hooks";

export const MAX_ATTACHMENT_BYTES = 10_485_760;
const ACCEPT = "application/pdf,image/png,image/jpeg";

const sizeLabel = (bytes: number) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export interface AttachmentsFieldProps {
  /** Título já salvo: anexa e apaga direto no servidor. Sem ele, os arquivos ficam "na fila" até salvar. */
  documentId?: string;
  attachments?: readonly TitleAttachment[];
  pending?: readonly File[];
  onPendingChange?: (files: File[]) => void;
  canEdit: boolean;
  /** Título que já teve pagamento: o comprovante fica guardado e não se apaga (o servidor responde 409). */
  deleteLocked?: boolean;
}

/**
 * F3-I1 — anexos do título (PDF, PNG ou JPEG, até 10 MB; o servidor confere o tipo pelo conteúdo). Antes de
 * salvar, os arquivos ficam na fila e sobem junto com o "Salvar"; no título salvo, sobem na hora.
 */
export function AttachmentsField({ documentId, attachments = [], pending = [], onPendingChange, canEdit, deleteLocked }: AttachmentsFieldProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const upload = useUploadAttachment();
  const remove = useDeleteAttachment();

  const onPick = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    const tooBig = list.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (tooBig) {
      toast.error(`"${tooBig.name}" passa de 10 MB. Reduza o arquivo e tente de novo.`);
      return;
    }
    if (!documentId) {
      onPendingChange?.([...pending, ...list]);
      return;
    }
    for (const file of list) {
      try {
        await upload.mutateAsync({ documentId, file });
        toast.success(`"${file.name}" anexado.`);
      } catch (error) {
        toast.error(financeErrorInfo(error).message);
      }
    }
  };

  const download = async (attachment: TitleAttachment) => {
    if (!documentId) return;
    try {
      const blob = await downloadAttachment(documentId, attachment.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = attachment.fileName;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    }
  };

  const drop = async (attachment: TitleAttachment) => {
    if (!documentId) return;
    try {
      await remove.mutateAsync({ documentId, attachmentId: attachment.id });
      toast.success("Anexo apagado.");
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    }
  };

  const empty = attachments.length === 0 && pending.length === 0;

  return (
    <div className="space-y-2">
      {empty ? <p className="text-sm text-muted-foreground">Nenhum arquivo anexado. Aceita PDF, PNG ou JPEG de até 10 MB.</p> : null}
      {attachments.length > 0 ? (
        <ul aria-label="Arquivos anexados" className="divide-y divide-border rounded-md border border-border">
          {attachments.map((attachment) => (
            <li key={attachment.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 truncate"><Paperclip className="mr-1 inline size-3.5" aria-hidden="true" />{attachment.fileName} <span className="text-muted-foreground">({sizeLabel(attachment.sizeBytes)})</span></span>
              <span className="flex shrink-0 gap-1">
                <Button type="button" variant="ghost" size="sm" aria-label={`Baixar ${attachment.fileName}`} onClick={() => void download(attachment)}>
                  <Download className="size-4" aria-hidden="true" />
                </Button>
                {canEdit && !deleteLocked ? (
                  <Button type="button" variant="ghost" size="sm" aria-label={`Apagar ${attachment.fileName}`} onClick={() => void drop(attachment)}>
                    <Trash2 className="size-4" aria-hidden="true" />
                  </Button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {pending.length > 0 ? (
        <ul aria-label="Arquivos para anexar ao salvar" className="divide-y divide-border rounded-md border border-border">
          {pending.map((file, index) => (
            <li key={`${file.name}-${index}`} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 truncate"><Paperclip className="mr-1 inline size-3.5" aria-hidden="true" />{file.name} <span className="text-muted-foreground">({sizeLabel(file.size)})</span></span>
              <Button type="button" variant="ghost" size="sm" aria-label={`Tirar ${file.name}`} onClick={() => onPendingChange?.(pending.filter((_, i) => i !== index))}>
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {canEdit ? (
        <div>
          <input ref={inputRef} id={inputId} aria-label="Escolher arquivo para anexar" tabIndex={-1} type="file" accept={ACCEPT} multiple className="sr-only" onChange={(event) => { void onPick(event.target.files); event.target.value = ""; }} />
          <Button type="button" variant="outline" size="sm" disabled={upload.isPending} onClick={() => inputRef.current?.click()}>
            <Paperclip className="mr-1 size-4" aria-hidden="true" /> Anexar arquivo
          </Button>
          {documentId && deleteLocked ? <p className="mt-1 text-xs text-muted-foreground">Este título já teve pagamento: os anexos ficam guardados como comprovante.</p> : null}
        </div>
      ) : null}
    </div>
  );
}
