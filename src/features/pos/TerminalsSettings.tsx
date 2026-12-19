import { useRef, useState } from "react";
import { Link } from "react-router";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type PosTerminal } from "./api";
import { useCreateTerminal, useTerminals, useUpdateTerminal } from "./hooks";
import { POS_SETTINGS_PATH } from "./PosSettingsForm";

/**
 * F5-D7 (ADR-0008 §2.1) — terminais do caixa ("Caixa 1", "Caixa 2"): ver com `pos.view`; cadastrar, renomear e desativar só com
 * `pos.approve`. Terminal nunca é apagado (desativado); com turno aberto o servidor recusa (409). Venda offline, fechamento cego
 * e etiqueta de balança ficam em Configurações › Caixa (`PosSettingsForm`, P-D7-c): a tela aponta para lá.
 */
export function TerminalsSettings() {
  const { can } = useAccess();
  const canApprove = can("pos", "approve");
  const query = useTerminals();
  const kind = useScreenState(query, { isEmpty: (data) => (data as PosTerminal[]).length === 0 });
  const [creating, setCreating] = useState(false);
  const [deactivating, setDeactivating] = useState<PosTerminal | null>(null);

  const columns: DataTableColumn<PosTerminal>[] = [
    { id: "name", header: "Terminal", cell: (terminal) => <span className="font-medium">{terminal.name}</span> },
    { id: "code", header: "Código", cell: (terminal) => terminal.code },
    { id: "status", header: "Situação", cell: (terminal) => (terminal.active ? "Ativo" : "Desativado") },
    {
      id: "actions",
      header: "Ações",
      cell: (terminal) => (canApprove && terminal.active ? (
        <Button type="button" size="sm" variant="outline" aria-label={`Desativar ${terminal.name}`} onClick={() => setDeactivating(terminal)}>Desativar</Button>
      ) : null),
    },
  ];

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" description={kind === "error" ? posErrorInfo(query.error).message : undefined}
      action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  return (
    <section aria-label="Terminais do caixa" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Terminais</h2>
        {canApprove ? <Button type="button" className="h-11" onClick={() => setCreating(true)}>Novo terminal</Button> : null}
      </div>
      <p className="text-sm text-muted-foreground">
        Venda sem internet, fechamento cego e etiqueta de balança valem para todos os caixas: ficam em{" "}
        <Link to={POS_SETTINGS_PATH} className="font-medium text-primary underline underline-offset-2">Configurações › Caixa</Link>.
      </p>
      <p className="text-xs text-muted-foreground">Ligar a venda sem internet e o fechamento cego: em Configurações → Caixa, com quem aprova.</p>
      <DataTable
        label="Terminais do caixa"
        columns={columns}
        rows={query.data ?? []}
        getRowId={(terminal) => terminal.id}
        state={query.isLoading ? "loading" : "ready"}
        emptyState={<ScreenState kind="empty" title="Nenhum terminal" description="Cadastre o primeiro terminal do caixa." headingLevel="h2" />}
      />
      {creating ? <NewTerminalDialog onClose={() => setCreating(false)} /> : null}
      {deactivating ? <DeactivateDialog terminal={deactivating} onClose={() => setDeactivating(null)} /> : null}
    </section>
  );
}

function NewTerminalDialog({ onClose }: { onClose: () => void }) {
  const mutation = useCreateTerminal();
  const keys = useRef(createIdempotencyKeeper("terminal")).current;
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const valid = name.trim().length > 0 && /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/u.test(code.trim());
  const submit = () => {
    if (!valid || mutation.isPending) return;
    const input = { name: name.trim(), code: code.trim().toUpperCase() };
    mutation.mutate({ idempotencyKey: keys.keyFor(JSON.stringify(input)), ...input }, {
      onSuccess: () => { keys.reset(); onClose(); },
      onError: (failure) => setError(posErrorInfo(failure).message),
    });
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Novo terminal</DialogTitle>
          <DialogDescription>O código é único na empresa (letras, números, hífen). CAIXA-1 é do Caixa 1 do sistema.</DialogDescription>
        </DialogHeader>
        <form aria-label="Novo terminal" className="space-y-3 text-sm" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <div className="space-y-1">
            <label htmlFor="terminal-nome" className="font-medium">Nome</label>
            <Input id="terminal-nome" className="h-11" maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="space-y-1">
            <label htmlFor="terminal-codigo" className="font-medium">Código</label>
            <Input id="terminal-codigo" className="h-11" maxLength={40} value={code} onChange={(event) => setCode(event.target.value)} />
          </div>
          {error ? <p role="alert" className="text-destructive">{error}</p> : null}
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>Voltar</Button>
            <Button type="submit" disabled={!valid || mutation.isPending} aria-busy={mutation.isPending}>Cadastrar terminal</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeactivateDialog({ terminal, onClose }: { terminal: PosTerminal; onClose: () => void }) {
  const mutation = useUpdateTerminal();
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{`Desativar ${terminal.name}`}</DialogTitle>
          <DialogDescription>O terminal sai da lista do caixa, mas nada é apagado: as vendas e os turnos dele continuam no histórico. Para voltar, reative depois.</DialogDescription>
        </DialogHeader>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={mutation.isPending}
            onClick={() => mutation.mutate({ id: terminal.id, patch: { active: false } }, { onSuccess: onClose, onError: (failure) => setError(posErrorInfo(failure).message) })}>
            Desativar terminal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
