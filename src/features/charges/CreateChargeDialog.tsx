import { Loader2, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo, type ChargeKind, type ChargeView } from "./api";
import { ChargeShare } from "./ChargeShare";
import { brl, CREATE_OPTIONS, dayBr } from "./format";
import { useChargeableInstallments, useCreateCharge, usePendingKinds } from "./hooks";

const PENDING_TEXT = "Pronto, aguardando credencial";

const MISSING_LABEL: Record<string, string> = {
  document: "CPF ou CNPJ",
  email: "e-mail",
  phone: "telefone",
  address: "endereço",
  name: "nome",
  zipCode: "CEP",
};

/** "Faltam dados do pagador…" + o que falta, em palavras do cliente. */
function missingSuffix(error: unknown): string {
  if (!(error instanceof ApiError)) return "";
  const missing = error.details?.missing;
  if (!Array.isArray(missing) || missing.length === 0) return "";
  const labels = missing.filter((item): item is string => typeof item === "string").map((item) => MISSING_LABEL[item] ?? item);
  return labels.length > 0 ? ` Falta: ${labels.join(", ")}.` : "";
}

export interface CreateChargeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Parcela já escolhida (vindo de "Cobrar" numa parcela). Sem ela, a pessoa busca a parcela em aberto. */
  installmentId?: string;
  /** Texto curto da parcela escolhida ("Aluguel · R$ 400,00"). */
  summary?: string;
  onCreated?: (charge: ChargeView) => void;
}

export function CreateChargeDialog(props: CreateChargeDialogProps) {
  if (!props.open) return null;
  return <CreateChargeDialogBody {...props} />;
}

/**
 * F3-I4 — "Cobrar": escolher a parcela em aberto, o jeito de cobrar (boleto com Pix, Pix ou link de cartão em
 * até 12x) e gerar. Cada jeito sem provedor conectado fica desabilitado com "Pronto, aguardando credencial".
 * O resultado traz linha digitável, Pix copia e cola, QR, link da página e os atalhos de envio. A chave de
 * idempotência é a mesma enquanto a pessoa repete o mesmo pedido (clique duplo, rede que caiu): nunca duas
 * cobranças.
 */
function CreateChargeDialogBody({ onOpenChange, installmentId: fixedInstallment, summary, onCreated }: CreateChargeDialogProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const create = useCreateCharge();
  const keeper = useRef(createIdempotencyKeeper("cobranca"));
  const busyRef = useRef(false);
  const touched = useRef(false);

  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<string | null>(fixedInstallment ?? null);
  const [kind, setKind] = useState<Exclude<ChargeKind, "pix_automatico">>("boleto_pix");
  const [cardInstallments, setCardInstallments] = useState(12);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [charge, setCharge] = useState<ChargeView | null>(null);

  const installmentId = fixedInstallment ?? picked;
  const options = useChargeableInstallments(search, fixedInstallment === undefined);
  const { pending, declared, markPending } = usePendingKinds(can("charges", "view"));

  // Quando as Integrações dizem que o provedor da opção padrão está sem credencial, a primeira que funciona já vem marcada.
  useEffect(() => {
    if (touched.current || !declared.has(kind)) return;
    const next = CREATE_OPTIONS.find((option) => !pending.has(option.kind));
    if (next) setKind(next.kind);
  }, [declared, pending, kind]);

  const unavailable = pending.has(kind);
  const canGenerate = Boolean(installmentId) && !unavailable && !busy;
  const fingerprint = `${installmentId}|${kind}|${kind === "cartao_link" ? cardInstallments : 0}`;

  const generate = async () => {
    if (busyRef.current || !installmentId || unavailable) return;
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const made = await create.mutateAsync({
        installmentId,
        kind,
        ...(kind === "cartao_link" ? { maxInstallments: cardInstallments } : {}),
        idempotencyKey: keeper.current.keyFor(fingerprint),
      });
      keeper.current.reset();
      setCharge(made);
      onCreated?.(made);
    } catch (error) {
      const info = financeErrorInfo(error);
      if (info.providerPending) {
        markPending(kind);
        setProblem(`${PENDING_TEXT}: o provedor desta cobrança ainda não foi conectado, então nada foi gerado. Conecte em Configurações › Integrações.`);
      } else {
        setProblem(`${info.message}${missingSuffix(error)}`);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const items = useMemo(() => options.data ?? [], [options.data]);

  return (
    <Dialog open onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Cobrar</DialogTitle>
          <DialogDescription>
            {charge ? "Mande o link ao cliente: ele paga sem criar conta." : (summary ? `${summary}. ` : "") + "Escolha como o cliente vai pagar. Ele recebe um link."}
          </DialogDescription>
        </DialogHeader>

        {charge ? (
          <div className="space-y-4">
            <p role="status" className="text-sm font-medium text-foreground">Cobrança gerada</p>
            <ChargeShare charge={charge} />
          </div>
        ) : (
          <div className="space-y-4">
            {problem ? (
              <p
                role={problem.startsWith(PENDING_TEXT) ? "status" : "alert"}
                className={problem.startsWith(PENDING_TEXT) ? "rounded-md border border-border bg-muted p-3 text-sm" : "rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger"}
              >
                {problem}
              </p>
            ) : null}

            {fixedInstallment === undefined ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Parcela a receber</legend>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
                  <Input type="search" aria-label="Buscar parcela" placeholder="Cliente ou descrição" value={search} className="pl-8" onChange={(event) => setSearch(event.target.value)} />
                </div>
                {options.isPending ? <p role="status" className="text-sm text-muted-foreground">Buscando parcelas em aberto…</p> : null}
                {options.isError ? <p role="alert" className="text-sm text-danger">{financeErrorInfo(options.error).message}</p> : null}
                {options.isSuccess && items.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma parcela a receber em aberto{search ? " com essa busca" : ""}.</p> : null}
                <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                  {items.map((item) => (
                    <label key={item.installmentId} className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
                      <input type="radio" name="parcela" className="mt-1 size-4 accent-primary" checked={picked === item.installmentId} onChange={() => setPicked(item.installmentId)} />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium">{item.partyName ?? "Sem cliente"} · {item.description}</span>
                        <span className="block text-muted-foreground">Parcela {item.number}/{item.installments} · vence {dayBr(item.dueDate, companyZone)} · {brl(item.openCents)}{item.overdue ? " · vencida" : ""}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Como cobrar</legend>
              {CREATE_OPTIONS.map((option) => {
                const disabled = pending.has(option.kind);
                return (
                  <label
                    key={option.kind}
                    className={`flex items-start gap-3 rounded-md border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${disabled ? "cursor-not-allowed border-border opacity-70" : "cursor-pointer border-border"}`}
                  >
                    <input
                      type="radio"
                      name="como-cobrar"
                      className="mt-1 size-4 accent-primary"
                      checked={kind === option.kind}
                      disabled={disabled || busy}
                      onChange={() => { touched.current = true; setKind(option.kind); }}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">{option.title}</span>
                      <span className="block text-muted-foreground">{option.help}</span>
                      {disabled ? <span className="mt-1 inline-block rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">{PENDING_TEXT}</span> : null}
                    </span>
                  </label>
                );
              })}
            </fieldset>

            {kind === "cartao_link" ? (
              <Field label="Parcelar em até">
                <NativeSelect value={String(cardInstallments)} disabled={busy} onChange={(event) => setCardInstallments(Number(event.target.value))}>
                  {Array.from({ length: 12 }, (_, index) => index + 1).map((count) => (
                    <option key={count} value={count}>{count === 1 ? "1x (à vista)" : `${count}x`}</option>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {charge ? (
            <Button type="button" onClick={() => onOpenChange(false)}>Pronto</Button>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
              <Button type="button" disabled={!canGenerate} onClick={() => void generate()}>
                {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Gerar cobrança
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
