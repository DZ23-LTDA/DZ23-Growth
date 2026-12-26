import { FileText, Pencil, Plus, Send } from "lucide-react";
import { useState } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo, type FiscalDocument } from "../api";
import { brl, dateBr } from "../format";
import { useOriginDocuments, usePartyOptions } from "../transport/hooks";
import { CancelNoteAction, NoteLine } from "../transport/NoteActions";
import { SuccessNote } from "../settings/shared";

import { DCE_ROLE_LABEL, type DceDeclarationView } from "./api";
import { DceForm } from "./DceForm";
import { DcePreviewDialog } from "./DcePreviewDialog";
import { useDceDeclarations } from "./hooks";

type FormState = { declaration: DceDeclarationView | null } | null;

/**
 * F4-M8b — declarações de conteúdo (origem da DC-e, modelo 99), com a nota ligada a cada uma. A DC-e não é nota fiscal: não tem imposto,
 * não substitui a NF-e e, sem o credenciamento do papel de quem assina, a emissão fica bloqueada (a prévia mostra o passo a passo).
 * Declaração com DC-e emitida fica travada (só se cria outra). O estado de cada nota é do servidor: "autorizada" só quando a nota volta
 * autorizada. DC-e fica em "Mais tipos" (loja virtual e transporte), nunca em aba própria.
 */
export function DcePanel() {
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const canCreate = can("fiscal", "create");
  const declarations = useDceDeclarations(canView);
  const parties = usePartyOptions(canView);
  const [form, setForm] = useState<FormState>(null);
  const [saved, setSaved] = useState(false);
  const items = declarations.data?.items ?? [];
  const partyName = (id: string | null) => (parties.data ?? []).find((party) => party.id === id)?.name ?? (id !== null && !(can("customers") && can("suppliers")) && !parties.isFetching ? RESTRICTED.toLowerCase() : null);

  const body = () => {
    if (!canView) return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />;
    if (declarations.isPending) return <ScreenState kind="loading" title="Carregando as declarações…" />;
    if (declarations.isError) {
      const info = fiscalErrorInfo(declarations.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as declarações" description={info.message} action={{ label: "Tentar de novo", onClick: () => void declarations.refetch() }} />
      );
    }
    if (items.length === 0) {
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhuma declaração de conteúdo ainda"
          description="A declaração é a operação de origem da DC-e: quem envia, quem recebe e o que vai na encomenda."
          {...(canCreate ? { action: { label: "Nova declaração", onClick: () => setForm({ declaration: null }) } } : {})}
        />
      );
    }
    return (
      <ul aria-label="Declarações de conteúdo" className="space-y-3">
        {items.map((declaration) => (
          <DeclarationRow
            key={declaration.id}
            declaration={declaration}
            recipient={partyName(declaration.recipientPartyId)}
            onEdit={() => { setSaved(false); setForm({ declaration }); }}
          />
        ))}
      </ul>
    );
  };

  return (
    <section aria-labelledby="dce-titulo" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="dce-titulo" className="text-lg font-semibold">Declarações de conteúdo (DC-e)</h2>
        {canView && canCreate && declarations.isSuccess && items.length > 0 ? (
          <Button type="button" size="sm" onClick={() => { setSaved(false); setForm({ declaration: null }); }}><Plus aria-hidden="true" />Nova declaração</Button>
        ) : null}
      </div>
      <p role="note" aria-label="A DC-e não é nota fiscal" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
        A DC-e é uma declaração para transportar bens quando nota fiscal não é exigida. Ela não substitui nem desobriga a nota fiscal.
      </p>
      {saved ? <SuccessNote>Declaração salva. Abra a prévia para conferir e emitir a DC-e.</SuccessNote> : null}
      {body()}
      {form ? (
        <DceForm
          key={form.declaration?.id ?? "nova"}
          open
          onOpenChange={(open) => { if (!open) setForm(null); }}
          declaration={form.declaration}
          onSaved={() => { setForm(null); setSaved(true); }}
        />
      ) : null}
    </section>
  );
}

interface RowProps {
  declaration: DceDeclarationView;
  recipient: string | null;
  onEdit: () => void;
}

function DeclarationRow({ declaration, recipient, onEdit }: RowProps) {
  const { can } = useAccess();
  // FIX-O9 (f): a DC-e desta declaração pelo filtro do servidor (origem), não entre as mais recentes.
  const notes = useOriginDocuments({ kind: "declaracao_conteudo", id: declaration.id }, { type: "dce" });
  const documentsReady = notes.isSuccess;
  const live: FiscalDocument | null = notes.data?.live ?? null;
  const last: FiscalDocument | null = notes.data?.last ?? null;
  const canCreate = can("fiscal", "create");
  const canEdit = can("fiscal", "edit");
  const [preview, setPreview] = useState(false);
  const locked = declaration.locked || live !== null;
  const count = declaration.items.length;

  return (
    <li aria-label={`Declaração de ${dateBr(declaration.factDate)}`} className="space-y-3 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 space-y-0.5">
          <h3 className="flex items-center gap-1.5 break-words font-semibold"><FileText className="size-4 shrink-0" aria-hidden="true" />Para {recipient ?? "o destinatário"}</h3>
          <p className="text-xs text-muted-foreground">{DCE_ROLE_LABEL[declaration.emitterRole]} · {count} {count === 1 ? "item" : "itens"} · fato em {dateBr(declaration.factDate)}</p>
        </div>
        <span className="tabular-nums font-semibold">{brl(declaration.totalCents)}</span>
      </div>
      {last ? <NoteLine document={last} /> : null}
      {notes.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <p>Não foi possível ler a DC-e desta declaração agora; emitir fica indisponível até conseguir.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void notes.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {locked ? <p className="text-xs text-muted-foreground">DC-e emitida: a declaração não pode mais ser alterada. Para declarar outra encomenda, crie uma declaração nova.</p> : null}
      <div className="flex flex-wrap items-start gap-2">
        {/* FIX-O9 (27): Editar só depois de saber se há DC-e viva (o mesmo sinal do Emitir). */}
        {!locked && canEdit && documentsReady ? <Button type="button" size="sm" variant="outline" onClick={onEdit}><Pencil aria-hidden="true" />Editar declaração</Button> : null}
        {!locked && canCreate && documentsReady ? <Button type="button" size="sm" onClick={() => setPreview(true)}><Send aria-hidden="true" />Prévia e emitir DC-e</Button> : null}
        {live ? <CancelNoteAction document={live} buttonLabel="Cancelar DC-e" /> : null}
      </div>
      {preview ? <DcePreviewDialog open onOpenChange={setPreview} declarationId={declaration.id} establishmentId={declaration.establishmentId} /> : null}
    </li>
  );
}
