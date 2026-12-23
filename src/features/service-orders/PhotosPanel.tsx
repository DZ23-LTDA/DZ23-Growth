import { Camera, ImageIcon, Trash2 } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { EDITABLE_STATUSES, MAX_PHOTO_BYTES, serviceOrderErrorInfo, type ServiceOrderDetail } from "./api";
import { dateTimeBr, sizeText } from "./format";
import { useAddPhoto, useOpenAttachment, useRemovePhoto } from "./hooks";
import { ErrorNote } from "./ErrorNote";

/** Lê o arquivo como base64 puro (sem `data:...;base64,`), que é o que a rota de fotos recebe. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("leitura da foto falhou"));
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      resolve(text.slice(text.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * F5-E5 — fotos da OS: câmera do celular (`capture`) ou arquivo. Foto acima de 10 MiB é recusada AQUI, antes de ler e enviar, com
 * o aviso de como resolver; o servidor confere de novo (tipo pelo conteúdo, limite e guarda). Só até a execução.
 */
export function PhotosPanel({ order }: { order: ServiceOrderDetail }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const editable = can("service_orders", "edit") && EDITABLE_STATUSES.includes(order.status);
  const add = useAddPhoto(order.id);
  const remove = useRemovePhoto(order.id);
  const openLink = useOpenAttachment(order.id);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = useRef(false);
  const photos = order.photos.filter((photo) => photo.kind === "foto" && photo.removedAt === null);

  const pick = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    input.value = "";
    if (!file || busy.current) return;
    setProblem(null);
    if (!file.type.startsWith("image/")) {
      setProblem("O arquivo não é uma imagem. Tire uma foto ou escolha um JPEG, PNG ou WebP.");
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      setProblem(`A foto "${file.name}" tem ${sizeText(file.size)} e o limite é 10 MiB. Tire de novo com resolução menor ou escolha outra; nada foi enviado.`);
      return;
    }
    busy.current = true;
    try {
      const contentBase64 = await readBase64(file);
      await add.mutateAsync({ mimeType: file.type, filename: file.name, contentBase64 });
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível enviar a foto. Tente de novo.").message);
    } finally {
      busy.current = false;
    }
  };

  const open = async (attachmentId: string) => {
    setProblem(null);
    try {
      const url = await openLink.mutateAsync(attachmentId);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível abrir a foto agora.").message);
    }
  };

  const erase = async (attachmentId: string) => {
    setProblem(null);
    try {
      await remove.mutateAsync(attachmentId);
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível apagar a foto.").message);
    }
  };

  return (
    <section aria-labelledby="os-fotos" className="space-y-3 rounded-lg border border-border p-4">
      <h2 id="os-fotos" className="text-base font-semibold">Fotos</h2>
      {photos.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma foto ainda. Use a câmera do celular para registrar o equipamento.</p> : null}
      {photos.length > 0 ? (
        <ul aria-label="Fotos da ordem de serviço" className="space-y-2">
          {photos.map((photo, index) => (
            <li key={photo.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2 text-sm">
              <span className="flex items-center gap-2">
                <ImageIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                <span>{`Foto ${index + 1}`}</span>
                <span className="text-xs text-muted-foreground">{`${sizeText(photo.sizeBytes)} · ${dateTimeBr(photo.createdAt, companyZone)}`}</span>
              </span>
              <span className="flex gap-2">
                <Button type="button" size="sm" variant="outline" className="min-h-9" aria-label={`Abrir foto ${index + 1}`} onClick={() => void open(photo.id)}>Abrir</Button>
                {editable ? (
                  <Button type="button" size="sm" variant="ghost" className="min-h-9" aria-label={`Apagar foto ${index + 1}`} onClick={() => void erase(photo.id)}>
                    <Trash2 className="size-4" aria-hidden="true" />
                  </Button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {editable ? (
        <div className="space-y-1.5">
          <Label htmlFor="os-foto-arquivo" className="flex items-center gap-2"><Camera className="size-4" aria-hidden="true" />Tirar ou escolher foto</Label>
          <input
            id="os-foto-arquivo"
            type="file"
            accept="image/*"
            capture="environment"
            className="block w-full text-sm file:mr-3 file:min-h-9 file:rounded-md file:border file:border-input file:bg-background file:px-3 file:text-sm"
            onChange={(event) => void pick(event)}
          />
          <p className="text-xs text-muted-foreground">JPEG, PNG ou WebP, até 10 MiB cada.</p>
        </div>
      ) : null}
      {problem ? <ErrorNote>{problem}</ErrorNote> : null}
    </section>
  );
}
