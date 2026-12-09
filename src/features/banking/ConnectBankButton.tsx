import { KeyRound, Landmark, Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FieldError } from "@/features/catalog/fields";

import { WAITING_CREDENTIAL, bankingErrorInfo, type BankConnection, type ConnectionHolder } from "./api";
import { useRevokeBankConnection, useStartBankConnection } from "./hooks";

export interface ConnectBankButtonProps {
  label?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  /** Conexão vencida que esta nova vai substituir (Reconectar): ela só é desligada depois que a nova estiver pronta. */
  replacing?: BankConnection;
  /** O perfil pode desligar conexões (`bank_accounts.delete`); sem isso, reconectar pede ajuda de quem administra. */
  canDisconnect?: boolean;
  /** Leva a pessoa ao site do banco (padrão: troca o endereço da janela). Os testes trocam. */
  goTo?: (url: string) => void;
}

function openBank(url: string): void {
  window.location.assign(url);
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Só `https` leva a pessoa ao banco; `http` vale apenas em desenvolvimento (localhost). */
function isWebUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname));
  } catch {
    return false;
  }
}

/**
 * F3-I2 — "Conectar banco" / "Reconectar": explica o que vai acontecer, começa a conexão no servidor
 * (D3) e leva a pessoa ao site do banco. A volta cai em `/dashboard/bancos/retorno`, que conclui e
 * abre o passo de ligar as contas. Sem credencial do provedor: "Pronto, aguardando credencial".
 */
export function ConnectBankButton({ label = "Conectar banco", variant = "default", size, replacing, canDisconnect = true, goTo = openBank }: ConnectBankButtonProps) {
  const baseId = useId().replace(/:/gu, "");
  const ids = { cpf: `${baseId}-cpf`, cnpj: `${baseId}-cnpj` };
  const [open, setOpen] = useState(false);
  const [cpf, setCpf] = useState("");
  const [cnpj, setCnpj] = useState("");
  const [cpfError, setCpfError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const submitting = useRef(false);
  // Conexão já criada nesta abertura: se desligar a vencida falhar, tentar de novo não cria outra.
  const started = useRef<{ url: string } | null>(null);
  const start = useStartBankConnection();
  const revoke = useRevokeBankConnection();
  const busy = start.isPending || revoke.isPending;
  const blockedByProfile = Boolean(replacing) && !canDisconnect;
  const title = replacing ? "Reconectar banco" : "Conectar banco";

  useEffect(() => {
    if (!open) return;
    setCpf("");
    setCnpj("");
    setCpfError(null);
    setProblem(null);
    setWaiting(false);
    submitting.current = false;
    started.current = null;
  }, [open]);

  const go = async () => {
    if (submitting.current) return;
    setProblem(null);
    setWaiting(false);
    if (cnpj.trim() !== "" && cpf.trim() === "") {
      setCpfError("Informe também o CPF do titular.");
      document.getElementById(ids.cpf)?.focus();
      return;
    }
    setCpfError(null);
    const holder: ConnectionHolder | null = cpf.trim() === "" ? null : { cpf: cpf.trim(), ...(cnpj.trim() === "" ? {} : { cnpj: cnpj.trim() }) };
    submitting.current = true;
    try {
      // Primeiro a conexão nova: se ela falhar, a vencida continua como está e nada se perde.
      if (!started.current) {
        const created = await start.mutateAsync(holder ? { holder } : {});
        if (!isWebUrl(created.url)) {
          setProblem("O endereço do banco veio fora do formato esperado. Tente de novo; se continuar, avise o suporte.");
          return;
        }
        started.current = { url: created.url };
      }
      if (replacing) {
        try {
          await revoke.mutateAsync(replacing.id);
        } catch (error) {
          setProblem(`A conexão nova está pronta, mas não deu para desligar a autorização vencida: ${bankingErrorInfo(error).message} Toque em “Ir para o banco” de novo; a conexão nova é reaproveitada.`);
          return;
        }
      }
      goTo(started.current.url);
    } catch (error) {
      const info = bankingErrorInfo(error);
      if (info.waitingCredential) setWaiting(true);
      else setProblem(info.message);
    } finally {
      submitting.current = false;
    }
  };

  return (
    <>
      <Button type="button" variant={variant} size={size} onClick={() => setOpen(true)}>
        <Landmark aria-hidden="true" />
        {label}
      </Button>
      <Dialog open={open} onOpenChange={(next) => (busy ? undefined : setOpen(next))}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              Você vai ao site do seu banco autorizar o acesso ao extrato (Open Finance). O DZ23 só lê o extrato: não movimenta dinheiro nem vê a sua senha.
            </DialogDescription>
          </DialogHeader>

          {replacing ? (
            <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
              {blockedByProfile
                ? "A conexão atual venceu e precisa ser desligada antes de conectar de novo. Peça a quem administra a empresa para desligá-la."
                : "Primeiro preparamos a conexão nova; só depois a autorização vencida é desligada. O extrato já importado fica."}
            </p>
          ) : null}

          {waiting ? (
            <div role="status" className="flex gap-3 rounded-md border border-border bg-muted p-3 text-sm">
              <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-medium text-foreground">{WAITING_CREDENTIAL}</p>
                <p className="text-muted-foreground">
                  A conexão automática está pronta e espera a credencial do provedor; quem administra a empresa configura em Configurações › Integrações.
                  Enquanto isso, importe o extrato em OFX ou CSV na conciliação.
                </p>
              </div>
            </div>
          ) : null}

          {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}

          {!blockedByProfile ? (
            <form
              noValidate
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void go();
              }}
            >
              <p className="text-xs text-muted-foreground">Alguns bancos pedem os documentos do titular. Os dados vão só ao banco e não ficam salvos no DZ23.</p>
              <div className="space-y-1">
                <Field label="CPF do titular (se o banco pedir)" id={ids.cpf}>
                  <Input
                    id={ids.cpf}
                    value={cpf}
                    inputMode="numeric"
                    autoComplete="off"
                    aria-invalid={cpfError ? true : undefined}
                    aria-describedby={cpfError ? `${ids.cpf}-erro` : undefined}
                    onChange={(event) => setCpf(event.target.value)}
                  />
                </Field>
                <FieldError id={`${ids.cpf}-erro`} message={cpfError ?? undefined} />
              </div>
              <Field label="CNPJ da empresa (se o banco pedir)" id={ids.cnpj}>
                <Input id={ids.cnpj} value={cnpj} inputMode="numeric" autoComplete="off" onChange={(event) => setCnpj(event.target.value)} />
              </Field>
              <DialogFooter>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Cancelar</Button>
                <Button type="submit" disabled={busy}>
                  {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                  Ir para o banco
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <DialogFooter>
              <Button type="button" onClick={() => setOpen(false)}>Entendi</Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
