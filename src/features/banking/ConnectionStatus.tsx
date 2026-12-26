import { AlertTriangle, Link2, Loader2, RefreshCw, Unlink } from "lucide-react";
import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button.variants";

import { bankingErrorInfo, type BankConnection } from "./api";
import { ConnectBankButton } from "./ConnectBankButton";
import { timeAgo } from "./format";
import { useRevokeBankConnection, useSyncBankConnection } from "./hooks";

export interface ConnectionStatusProps {
  connection: BankConnection;
  /** `bank_accounts.create`: começar uma conexão nova (reconectar). */
  canConnect: boolean;
  /** `reconciliation.create`: pedir a atualização do extrato. */
  canSync: boolean;
  /** `bank_accounts.delete`: desligar a conexão. */
  canDisconnect: boolean;
  now?: Date;
}

function newLines(inserted: number): string {
  if (inserted === 0) return "Nenhum lançamento novo no extrato.";
  return inserted === 1 ? "1 lançamento novo no extrato." : `${inserted} lançamentos novos no extrato.`;
}

/**
 * F3-I2 — situação da conexão do banco no cartão da conta, sempre visível (PROPOSTA §2):
 * "Atualizado há 2 horas", "Conexão expirada — Reconectar" ou "A última atualização falhou".
 * Desligar pede confirmação e diz o que continua valendo.
 */
export function ConnectionStatus({ connection, canConnect, canSync, canDisconnect, now = new Date() }: ConnectionStatusProps) {
  const companyZone = useCompanyZone();
  const sync = useSyncBankConnection();
  const revoke = useRevokeBankConnection();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const bank = connection.institutionName ?? "o banco";

  if (connection.status === "revogada" || connection.status === "pendente") return null;

  const runSync = async () => {
    setNotice(null);
    setProblem(null);
    try {
      const result = await sync.mutateAsync(connection.id);
      setNotice(newLines(result.inserted));
    } catch (error) {
      setProblem(bankingErrorInfo(error).message);
    }
  };

  const disconnect = async () => {
    setProblem(null);
    try {
      await revoke.mutateAsync(connection.id);
      setConfirming(false);
    } catch (error) {
      setConfirming(false);
      setProblem(bankingErrorInfo(error).message);
    }
  };

  const expired = connection.status === "expirada";
  const failed = connection.status === "erro";

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
      {expired ? (
        <div className="space-y-2">
          <p className="flex items-start gap-2 font-medium text-warning">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>Conexão expirada</span>
          </p>
          <p className="text-muted-foreground">O extrato de {bank} parou de chegar sozinho. Reconecte para voltar a receber.</p>
          {canConnect ? (
            <ConnectBankButton label="Reconectar" variant="outline" size="sm" replacing={connection} canDisconnect={canDisconnect} />
          ) : (
            <p className="text-muted-foreground">Peça a quem administra a empresa para reconectar.</p>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <p className="flex items-start gap-2 text-foreground">
            {failed ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" /> : <Link2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />}
            <span className="min-w-0">
              {failed ? <span className="block font-medium">A última atualização falhou</span> : <span className="block font-medium">Conectado a {bank}</span>}
              <span className="block text-muted-foreground">
                {connection.lastSuccessAt ? `Atualizado ${timeAgo(connection.lastSuccessAt, companyZone, now)}` : "Ainda sem atualização"}
              </span>
            </span>
          </p>
          {connection.nextAction ? <p className="text-muted-foreground">{connection.nextAction}</p> : null}
          {canSync || canDisconnect ? (
            <div className="flex flex-wrap gap-2">
              {canSync ? (
                <Button type="button" variant="outline" size="sm" disabled={sync.isPending} onClick={() => void runSync()}>
                  {sync.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
                  {failed ? "Tentar de novo" : "Atualizar agora"}
                </Button>
              ) : null}
              {canDisconnect ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(true)}>
                  <Unlink aria-hidden="true" />
                  Desligar conexão
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {notice ? <p role="status" className="text-foreground">{notice}</p> : null}
      {problem ? <p role="alert" className="text-danger">{problem}</p> : null}

      <AlertDialog open={confirming} onOpenChange={(next) => (revoke.isPending ? undefined : setConfirming(next))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Desligar a conexão com {bank}?</AlertDialogTitle>
            <AlertDialogDescription>
              O extrato deixa de chegar sozinho. O extrato já importado fica. Você pode conectar de novo quando quiser.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoke.isPending}>Cancelar</AlertDialogCancel>
            <button
              type="button"
              className={buttonVariants({ variant: "destructive" })}
              disabled={revoke.isPending}
              onClick={() => void disconnect()}
            >
              {revoke.isPending ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Desligar
            </button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
