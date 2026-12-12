import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FieldError } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import type { FiscalDocument } from "../api";
import { noteHeading } from "../detail/labels";

import { transportErrorInfo, type DeliveryProofResult, type TransportErrorInfo } from "./api";
import { outcomeText } from "./event-flow";
import { useRegisterDeliveryProof } from "./hooks";
import { TransportProblemAlert } from "./shared";

export interface DeliveryProofDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** CT-e ou CT-e Simplificado autorizado (o CT-e OS, modelo 67, não tem este evento). */
  document: FiscalDocument;
}

/** SHA-1 em Base64 (leiaute `hashEntrega`): 27 caracteres e o `=` final. */
const BASE64_SHA1 = /^[A-Za-z0-9+/]{27}=$/u;

type Errors = Partial<Record<"deliveredAt" | "receiverDocument" | "receiverName" | "deliveryHash" | "deliveryHashAt", string>>;

/**
 * F4-M8a — comprovante de entrega do CT-e (evento 110180). Os dados (quem recebeu, quando, hash da imagem da entrega) vêm de quem
 * capturou a entrega; o servidor monta o evento. A chave de idempotência é a mesma para o mesmo conteúdo (rede que caiu, clique
 * duplo): o servidor nunca registra dois eventos. "Registrado" só quando o servidor devolve o evento registrado.
 */
export function DeliveryProofDialog({ open, onOpenChange, document }: DeliveryProofDialogProps) {
  const [deliveredAt, setDeliveredAt] = useState("");
  const [receiverDocument, setReceiverDocument] = useState("");
  const [receiverName, setReceiverName] = useState("");
  const [latitude, setLatitude] = useState("");
  const [longitude, setLongitude] = useState("");
  const [deliveryHash, setDeliveryHash] = useState("");
  const [deliveryHashAt, setDeliveryHashAt] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [result, setResult] = useState<DeliveryProofResult | null>(null);
  const [keeper] = useState(() => createIdempotencyKeeper("comprovante-entrega"));
  const busyRef = useRef(false);
  const register = useRegisterDeliveryProof(document.id);
  if (!open) return null;

  const submit = async () => {
    if (busyRef.current) return;
    const next: Errors = {};
    if (!deliveredAt) next.deliveredAt = "Informe a data e a hora da entrega.";
    if (receiverDocument.trim().length < 2) next.receiverDocument = "Informe o documento de quem recebeu a carga.";
    if (receiverName.trim().length < 2) next.receiverName = "Informe quem recebeu a carga.";
    if (!BASE64_SHA1.test(deliveryHash.trim())) next.deliveryHash = "Informe o hash da entrega (SHA-1 em Base64, 28 caracteres).";
    if (!deliveryHashAt) next.deliveryHashAt = "Informe a data e a hora do hash.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const fields = {
      // FIX-O9 (17): data e hora LOCAIS do campo; o servidor aplica o fuso do estabelecimento da nota (MT/AM/AC não são -03:00).
      deliveredAt,
      receiverDocument: receiverDocument.trim(),
      receiverName: receiverName.trim(),
      ...(latitude.trim() ? { latitude: latitude.trim() } : {}),
      ...(longitude.trim() ? { longitude: longitude.trim() } : {}),
      deliveryHash: deliveryHash.trim(),
      deliveryHashAt,
    };
    busyRef.current = true;
    setProblem(null);
    try {
      setResult(await register.mutateAsync({ ...fields, idempotencyKey: keeper.keyFor(JSON.stringify(fields)) }));
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  const field = (key: keyof Errors) => <FieldError id={`erro-${key}`} message={errors[key]} />;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Comprovante de entrega</DialogTitle>
          <DialogDescription>{noteHeading(document.type, document.number, document.series)}: registre quem recebeu a carga. O servidor monta o evento e a autoridade confirma.</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <div role="status" aria-label="Resultado do comprovante" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
              {outcomeText(result.outcome, {
                done: "Comprovante de entrega registrado.",
                rejected: "O comprovante não foi registrado.",
                waiting: "A autoridade ainda não confirmou o comprovante. O DZ23 consulta de novo sozinho; você não precisa pedir outra vez.",
              })}
            </div>
            <DialogFooter><Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button></DialogFooter>
          </>
        ) : (
          <form onSubmit={(event) => { event.preventDefault(); void submit(); }} noValidate className="space-y-3 text-sm">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Field label="Data e hora da entrega"><Input type="datetime-local" value={deliveredAt} onChange={(event) => setDeliveredAt(event.target.value)} aria-invalid={errors.deliveredAt ? true : undefined} /></Field>
                {field("deliveredAt")}
              </div>
              <div className="space-y-1">
                <Field label="Documento de quem recebeu"><Input value={receiverDocument} maxLength={20} onChange={(event) => setReceiverDocument(event.target.value)} aria-invalid={errors.receiverDocument ? true : undefined} /></Field>
                {field("receiverDocument")}
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Field label="Nome de quem recebeu"><Input value={receiverName} maxLength={60} onChange={(event) => setReceiverName(event.target.value)} aria-invalid={errors.receiverName ? true : undefined} /></Field>
                {field("receiverName")}
              </div>
              <Field label="Latitude (opcional)"><Input inputMode="decimal" value={latitude} maxLength={12} onChange={(event) => setLatitude(event.target.value)} /></Field>
              <Field label="Longitude (opcional)"><Input inputMode="decimal" value={longitude} maxLength={12} onChange={(event) => setLongitude(event.target.value)} /></Field>
              <div className="space-y-1 sm:col-span-2">
                <Field label="Hash da entrega (SHA-1 em Base64)"><Input value={deliveryHash} maxLength={40} autoComplete="off" onChange={(event) => setDeliveryHash(event.target.value)} aria-invalid={errors.deliveryHash ? true : undefined} /></Field>
                <p className="text-xs text-muted-foreground">Calculado por quem capturou a entrega, a partir da chave do CT-e e da imagem do comprovante.</p>
                {field("deliveryHash")}
              </div>
              <div className="space-y-1">
                <Field label="Data e hora do hash"><Input type="datetime-local" value={deliveryHashAt} onChange={(event) => setDeliveryHashAt(event.target.value)} aria-invalid={errors.deliveryHashAt ? true : undefined} /></Field>
                {field("deliveryHashAt")}
              </div>
            </div>
            {problem ? <TransportProblemAlert info={problem} /> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Voltar</Button>
              <Button type="submit" disabled={register.isPending} aria-busy={register.isPending}>
                {register.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Registrar comprovante
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
