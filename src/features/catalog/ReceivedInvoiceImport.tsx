import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Camera, Loader2, QrCode, Upload } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/features/access/useAccess";
import { extractNfeAccessKey, fiscalService } from "@/services/fiscal.service";

import { useCatalogCompanyId } from "./hooks";
import { catalogKeys } from "./keys";

type BarcodeDetectorConstructor = new (options: { formats: string[] }) => { detect(source: ImageBitmap): Promise<Array<{ rawValue: string }>> };

/**
 * F2-I2 — "Importar nota fiscal" no Catálogo. A G2 tirou o botão porque a importação da NF-e
 * recebida gravava no recurso antigo; agora o servidor grava os itens no catálogo novo (NCM,
 * unidade e custo da nota) e a lista do catálogo é atualizada. A mesma nota não entra duas vezes.
 * Aparece só para quem pode importar nota (`fiscal.create`, o que o servidor exige) E cadastrar
 * produto (`products.create`).
 */
export function ReceivedInvoiceImportButton() {
  const { can } = useAccess();
  const [open, setOpen] = useState(false);

  if (!can("fiscal", "create") || !can("products", "create")) return null;

  // A janela (empresa, cache, leitura do QR) só monta quando aberta: o botão não depende de nada disso.
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <QrCode className="mr-1.5 size-4" aria-hidden="true" />
        Importar nota fiscal
      </Button>
      {open ? <ReceivedInvoiceImportDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ReceivedInvoiceImportDialog({ onClose }: { onClose: () => void }) {
  const companyId = useCatalogCompanyId();
  const queryClient = useQueryClient();
  const qrImageRef = useRef<HTMLInputElement>(null);
  const [accessKey, setAccessKey] = useState("");
  const [readingQr, setReadingQr] = useState(false);
  const [importing, setImporting] = useState(false);
  const setOpen = (next: boolean) => { if (!next) onClose(); };

  const importInvoice = async () => {
    const key = extractNfeAccessKey(accessKey);
    if (!key) {
      toast.error("Informe uma chave de acesso válida com 44 números.");
      return;
    }
    setImporting(true);
    try {
      const result = await fiscalService.importReceivedInvoice(key);
      await queryClient.invalidateQueries({ queryKey: catalogKeys.all(companyId) });
      setOpen(false);
      setAccessKey("");
      toast.success(result.replayed ? "Esta nota já tinha sido importada." : "Produtos da nota importados para o catálogo.", {
        description: `${result.created} criado(s) e ${result.updated} atualizado(s).`,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível consultar e importar esta nota.");
    } finally {
      setImporting(false);
    }
  };

  const readQrImage = async (file: File) => {
    const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
    if (!Detector) {
      toast.error("A leitura automática não está disponível neste navegador.", { description: "Cole a chave de 44 números impressa na nota." });
      return;
    }
    setReadingQr(true);
    try {
      const bitmap = await createImageBitmap(file);
      const result = await new Detector({ formats: ["qr_code"] }).detect(bitmap);
      bitmap.close();
      const key = result.map((item) => extractNfeAccessKey(item.rawValue)).find(Boolean);
      if (!key) throw new Error("QR Code sem chave de NF-e");
      setAccessKey(key);
      toast.success("Chave da nota lida. Confira e importe os produtos.");
    } catch {
      toast.error("Não consegui ler a chave neste QR Code.", { description: "Tire outra foto com boa luz ou cole os 44 números." });
    } finally {
      setReadingQr(false);
    }
  };

  return (
    <>
      <Dialog open onOpenChange={(next) => { if (!importing) setOpen(next); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Adicionar produtos pela nota fiscal</DialogTitle>
            <DialogDescription>
              Leia o QR Code ou cole a chave de 44 números. O DZ23 consulta a NF-e recebida da sua empresa, cadastra os itens no catálogo
              (com NCM, unidade e custo da nota) e não importa a mesma nota duas vezes.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <input
              ref={qrImageRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              aria-hidden="true"
              tabIndex={-1}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void readQrImage(file);
              }}
            />
            <Button type="button" variant="outline" className="w-full" disabled={readingQr || importing} onClick={() => qrImageRef.current?.click()}>
              {readingQr ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Camera className="mr-2 h-4 w-4" aria-hidden="true" />}
              Fotografar ou escolher QR Code
            </Button>
            <div className="space-y-1.5">
              <Label htmlFor="received-invoice-access-key">Chave de acesso da NF-e</Label>
              <Input
                id="received-invoice-access-key"
                inputMode="numeric"
                autoComplete="off"
                maxLength={200}
                placeholder="44 números"
                aria-describedby="received-invoice-access-key-hint"
                value={accessKey}
                onChange={(event) => setAccessKey(event.target.value)}
              />
              <p id="received-invoice-access-key-hint" className="text-xs text-muted-foreground">Também aceitamos o endereço completo copiado do QR Code.</p>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={importing} onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="button" disabled={!extractNfeAccessKey(accessKey) || importing} onClick={() => void importInvoice()}>
              {importing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Upload className="mr-2 h-4 w-4" aria-hidden="true" />}
              Consultar e importar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
