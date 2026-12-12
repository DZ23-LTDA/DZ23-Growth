import { Link } from "react-router";

import { fiscalSetupLink } from "./paths";

/**
 * FIX-O8 item 7 — próxima ação quando a emissão é recusada por remoção de certificado em andamento: a mensagem do servidor já diz
 * o que houve; aqui fica o caminho para concluir a remoção (repetir a remoção em Configurações fiscais) ou enviar outro certificado.
 */
export function CertificateRemovalNext({ establishmentId, onNavigate }: { establishmentId?: string; onNavigate?: () => void }) {
  return (
    <div className="space-y-1 text-foreground">
      <p>A remoção do certificado está em andamento: nenhuma nota sai até ela terminar.</p>
      <Link to={fiscalSetupLink("certificado", establishmentId)} onClick={onNavigate} className="font-medium underline underline-offset-2">Concluir a remoção do certificado</Link>
    </div>
  );
}
