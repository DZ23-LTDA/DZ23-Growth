import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useAccess } from "@/features/access/useAccess";
import { FiscalEnvironmentSeal, FiscalStatusBadge } from "@/features/fiscal/FiscalStatusBadge";
import { brl, dateBr } from "@/features/fiscal/format";
import { useFiscalDocuments, useFiscalModels } from "@/features/fiscal/hooks";
import { FISCAL_PATH, FISCAL_SETUP_PATH, fiscalDocumentPath } from "@/features/fiscal/paths";

import { FISCAL_MODEL_INFO } from "../../../backend/shared/src/fiscal-document-models";

import type { FiscalDocument, FiscalModelsInfo } from "@/features/fiscal/api";

/** As últimas notas que o Caixa mostra (as mais novas primeiro, como o servidor ordena). */
const LAST_DOCUMENTS = { limit: 10, offset: 0 } as const;

const PROVIDER_TEXT: Record<FiscalModelsInfo["provider"]["mode"], string> = {
  real: "Emissor de notas ligado.",
  simulador: "Emissor em simulação: as notas saem sem valor fiscal.",
  desligado: "Emissor de notas desligado: nenhuma nota é emitida pelo Caixa até a emissão ser configurada.",
};

function documentTitle(document: FiscalDocument): string {
  const model = FISCAL_MODEL_INFO[document.type]?.label ?? document.type.toUpperCase();
  if (!document.number) return model;
  return `${model} ${document.number}${document.series ? ` · série ${document.series}` : ""}`;
}

/**
 * F4-L1 — aba "Fiscal" do Caixa: o emissor da empresa e as últimas notas do domínio novo (`/api/fiscal/v2/*`). Estado,
 * número e valor são os que o servidor devolveu; a tela não monta nota nem calcula imposto. Emitir a nota da venda é pelo
 * botão da própria venda (emissão a partir da origem, F4-H1).
 */
export function PosFiscalTab() {
  const { can } = useAccess();
  // Sem "notas fiscais: ver" a aba nem pergunta ao servidor (ele negaria com 403).
  if (!can("fiscal", "view")) {
    return (
      <Card>
        <CardContent className="pt-6 text-sm text-muted-foreground">Seu perfil não vê as notas fiscais.</CardContent>
      </Card>
    );
  }
  return <PosFiscalSummary />;
}

function PosFiscalSummary() {
  const models = useFiscalModels();
  const documents = useFiscalDocuments(LAST_DOCUMENTS);
  const provider = models.data?.provider;
  const items = documents.data?.items ?? [];

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader><CardTitle className="text-base">Emissão de notas</CardTitle></CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className={provider?.mode === "real" ? undefined : "text-muted-foreground"}>
            {provider ? PROVIDER_TEXT[provider.mode] : models.isError ? "Não foi possível ler a configuração da emissão." : "Consultando a configuração da emissão…"}
          </p>
          <div className="flex flex-wrap gap-2">
            {provider?.mode === "desligado" ? (
              <Button asChild size="sm"><Link to={FISCAL_SETUP_PATH}>Configurar a emissão</Link></Button>
            ) : null}
            <Button asChild size="sm" variant="outline"><Link to={FISCAL_PATH}>Abrir notas fiscais</Link></Button>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle className="text-base">Últimas notas fiscais</CardTitle></CardHeader>
        <CardContent>
          {documents.isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando as notas…</p>
          ) : documents.isError ? (
            <p className="text-sm text-muted-foreground">Não foi possível carregar as notas. Tente de novo em instantes.</p>
          ) : items.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma nota fiscal emitida.</p>
          ) : (
            <ul aria-label="Últimas notas fiscais" className="divide-y">
              {items.map((document) => (
                <li key={document.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <div className="min-w-0">
                    <Link to={fiscalDocumentPath(document.id)} className="font-medium underline-offset-4 hover:underline">{documentTitle(document)}</Link>
                    <p className="text-xs text-muted-foreground">fato em {dateBr(document.factDate)}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="tabular-nums">{brl(document.totals.documentCents)}</span>
                    <FiscalStatusBadge status={document.status} />
                    <FiscalEnvironmentSeal environment={document.environment} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
