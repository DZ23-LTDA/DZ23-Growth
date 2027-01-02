import { Receipt } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { FISCAL_SETUP_PATH } from "../paths";

import type { IssueDocumentType, IssueOrigin, IssuedDocument, OriginGroup } from "./api";
import { useOriginDocuments } from "./hooks";
import { IssuePreviewDialog } from "./IssuePreviewDialog";
import { LinkedNote } from "./LinkedNote";

export interface IssueFromOriginButtonProps {
  origin: IssueOrigin;
  /** Modelo com que a prévia abre (venda: NF-e; ciclo do contrato: NFS-e; PDV: NFC-e). */
  type: IssueDocumentType;
  /** "Emitir nota" ou "Emitir NFC-e". */
  label: string;
  /** Outros modelos que a pessoa pode escolher na prévia. */
  allowedTypes?: IssueDocumentType[];
  /** Abre a prévia no primeiro modelo que o servidor indica para os itens (ele sabe se o cliente foi identificado). */
  usualFromServer?: boolean;
  /** `itemId` da linha → nome do item, só quando a prévia do servidor não trouxer a descrição. */
  itemLabels?: Record<string, string>;
  /** `false` (venda cancelada, por exemplo): só mostra as notas já ligadas. */
  issuable?: boolean;
  /** Título da seção; só aparece quando há algo a mostrar (nota ligada ou botão). */
  heading?: string;
  /** Motivo que impede emitir por aqui (a venda nasceu em outro lugar): aparece no lugar do botão. */
  blockedReason?: string;
  onIssued?: (document: IssuedDocument) => void;
}

const GROUP_LABEL: Record<OriginGroup["group"], { button: string; pending: string; unavailable: string }> = {
  produto: { button: "Emitir nota dos produtos", pending: "Produtos ainda sem nota", unavailable: "Produtos sem modelo de nota habilitado" },
  servico: { button: "Emitir nota dos serviços", pending: "Serviços ainda sem nota", unavailable: "Serviços sem modelo de nota habilitado" },
};

/** O que abre a prévia: o modelo e as escolhas de um grupo, ou o modelo padrão da operação. */
type Target = { type: IssueDocumentType; allowedTypes?: IssueDocumentType[] };

/**
 * F4-I3 + F4-SRV-TELAS — "Emitir nota" na venda, no ciclo do contrato e no PDV. Mostra a(s) nota(s) ligada(s) à operação
 * (as vivas, ou a última tentativa). Venda mista (produto + serviço): o servidor diz os grupos de itens e a nota viva de
 * cada um; a tela oferece a emissão SÓ do grupo ainda sem nota, nos modelos daquele grupo (uma nota viva por grupo — o
 * servidor recusa a segunda para os mesmos itens). Sem os grupos do servidor, vale o de antes: com nota viva, sem botão.
 */
export function IssueFromOriginButton({ origin, type, label, allowedTypes, usualFromServer = false, itemLabels, issuable = true, blockedReason, heading, onIssued }: IssueFromOriginButtonProps) {
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const canCreate = can("fiscal", "create");
  const documents = useOriginDocuments(origin, canView);
  const [target, setTarget] = useState<Target | null>(null);

  const loading = canView && documents.isPending;
  const known = documents.data;
  const live = known?.live ?? [];
  const shown = live.length > 0 ? live : (known?.documents ?? []).slice(0, 1);
  const groups = known?.groups ?? [];
  const mixed = groups.length > 1;
  const waitingGroups = groups.filter((group) => group.live === null);
  // Grupo sem nenhum modelo habilitado para o estabelecimento: não há prévia válida a abrir, só o motivo e a próxima ação.
  const pendingGroups = waitingGroups.filter((group) => group.types.length > 0);
  const unavailableGroups = waitingGroups.filter((group) => group.types.length === 0);

  const groupTarget = (group: OriginGroup): Target => {
    const choices = group.types.filter((choice) => !allowedTypes || allowedTypes.includes(choice));
    const types = choices.length > 0 ? choices : group.types;
    return { type: !usualFromServer && types.includes(type) ? type : types[0]!, ...(types.length > 1 ? { allowedTypes: types } : {}) };
  };
  // Com os grupos do servidor: um botão por grupo sem nota viva. Sem eles: um botão só, enquanto não houver nota viva.
  const buttons: Array<{ key: string; label: string; pending: string | null; target: Target }> = groups.length > 0
    ? pendingGroups.map((group) => ({
        key: group.group,
        label: mixed ? GROUP_LABEL[group.group].button : label,
        pending: mixed && live.length > 0 ? `${GROUP_LABEL[group.group].pending}: ${group.items.map((item) => item.description).join(", ")}` : null,
        target: groupTarget(group),
      }))
    : live.length === 0 ? [{ key: "padrao", label, pending: null, target: { type, ...(allowedTypes ? { allowedTypes } : {}) } }] : [];
  const canEmit = canCreate && issuable && buttons.length > 0;
  const showUnavailable = canCreate && issuable && !blockedReason && unavailableGroups.length > 0;

  return (
    <>
      {!loading && (shown.length > 0 || canEmit || showUnavailable) ? (
        <div className="space-y-2">
          {heading ? <h3 className="font-semibold">{heading}</h3> : null}
          {shown.map((document) => <LinkedNote key={document.id} document={document} />)}
          {canEmit && blockedReason ? <p className="text-sm text-muted-foreground">{blockedReason}</p> : null}
          {canEmit && !blockedReason ? buttons.map((button) => (
            <div key={button.key} className="space-y-1">
              {button.pending ? <p className="text-sm text-muted-foreground">{button.pending}</p> : null}
              <Button type="button" variant="outline" onClick={() => setTarget(button.target)}>
                <Receipt className="mr-2 size-4" aria-hidden="true" />
                {button.label}
              </Button>
            </div>
          )) : null}
          {showUnavailable ? (
            <div role="note" aria-label="Emissão indisponível" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
              {unavailableGroups.map((group) => (
                <p key={group.group}>{GROUP_LABEL[group.group].unavailable}: {group.items.map((item) => item.description).join(", ")}.</p>
              ))}
              <p>O estabelecimento ainda não está habilitado a emitir esse tipo de nota. Confira as configurações fiscais e tente de novo.</p>
              <Button asChild size="sm" variant="outline"><Link to={FISCAL_SETUP_PATH}>Abrir as configurações fiscais</Link></Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {target ? (
        <IssuePreviewDialog open onOpenChange={(open) => { if (!open) setTarget(null); }} origin={origin} type={target.type} allowedTypes={target.allowedTypes}
          itemLabels={itemLabels} onIssued={onIssued} />
      ) : null}
    </>
  );
}
