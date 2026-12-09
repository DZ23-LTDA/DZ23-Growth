import { CheckCircle2 } from "lucide-react";
import { Link } from "react-router";

import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import { dateBr } from "@/features/finance/format";

import type { LegacyItem } from "./api";
import { useLegacyReport } from "./hooks";
import { FINANCE_SETTINGS_PATH } from "./paths";

const RESOURCE: Record<string, { label: string; todo: string; to: string; cta: string }> = {
  finance: { label: "Título (conta a receber ou a pagar)", todo: "Lance o título de novo, com o valor e o vencimento certos.", to: "/dashboard/financeiro", cta: "Ir para o Financeiro" },
  "finance-categories": { label: "Categoria", todo: "Crie a categoria de novo na aba Categorias.", to: `${FINANCE_SETTINGS_PATH}?aba=categorias`, cta: "Ver categorias" },
  "finance-cost-centers": { label: "Centro de custo", todo: "Crie o centro de custo de novo na aba Centros de custo.", to: `${FINANCE_SETTINGS_PATH}?aba=centros`, cta: "Ver centros de custo" },
};

const CODES: Record<string, string> = {
  erro_banco: "Deu erro ao gravar no sistema novo.",
  nome_ausente: "Não tinha nome.",
  id_em_uso: "O código já é usado por outro cadastro.",
  valor_ausente: "Não tinha valor.",
  valor_nao_numerico: "O valor não era um número.",
  excluido_com_baixa: "Foi excluído, mas tinha pagamento registrado.",
  parcelas_demais: "Tinha parcelas demais.",
  empresa_inexistente: "A empresa do registro não existe mais.",
};

function reasonText(reason: string): string {
  return CODES[reason] ?? reason;
}

/** F3-J2: aviso da migração ("Migrado, confira: …"): o registro VEIO para o sistema novo. */
function cameWithWarning(item: LegacyItem): boolean {
  return item.code === "aviso" || (item.code === undefined && item.reason.startsWith("Migrado, confira"));
}

function CheckedItem({ item }: { item: LegacyItem }) {
  return (
    <li className="space-y-1 rounded-lg border border-border bg-card p-3 text-sm">
      <p className="break-words font-medium">{item.label ?? `Registro ${item.id.slice(0, 8)}`}</p>
      <p><span className="text-muted-foreground">O que conferir: </span>{item.reason.replace(/^Migrado, confira:\s*/u, "")}</p>
      {item.resource === "finance" ? <Link to="/dashboard/financeiro" className="font-medium underline underline-offset-2">Conferir no Financeiro</Link> : null}
    </li>
  );
}

function Item({ item }: { item: LegacyItem }) {
  const info = RESOURCE[item.resource];
  return (
    <li className="space-y-1 rounded-lg border border-border bg-card p-3 text-sm">
      <p className="break-words font-medium">{item.label ?? `Registro ${item.id.slice(0, 8)}`}</p>
      <p><span className="text-muted-foreground">Motivo: </span>{reasonText(item.reason)}</p>
      <p>
        <span className="text-muted-foreground">O que fazer: </span>
        {info?.todo ?? "Cadastre de novo no DZ23."}{" "}
        {info ? <Link to={info.to} className="font-medium underline underline-offset-2">{info.cta}</Link> : null}
      </p>
    </li>
  );
}

/** Configurações › Do sistema antigo: o que o corte do financeiro antigo não trouxe, com o motivo e o que fazer (relatório da C3). */
export function LegacyFinanceReport() {
  const { can } = useAccess();
  const allowed = can("settings", "edit");
  const query = useLegacyReport(allowed);

  if (!allowed) {
    return <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">Só quem administra a empresa vê este relatório.</p>;
  }

  return (
    <ScreenBody
      query={query}
      isEmpty={() => false}
      empty={{ title: "Nada ficou para trás" }}
      loadingTitle="Carregando o relatório…"
    >
      {(() => {
        const report = query.data;
        if (!report) return null;
        const financeAll = report.items.filter((item) => item.resource.startsWith("finance"));
        // Os avisos ("Migrado, confira") vieram: ficam numa lista à parte, sem "lance de novo" (evita título em dobro).
        const checked = financeAll.filter(cameWithWarning);
        const finance = financeAll.filter((item) => !cameWithWarning(item));
        const financeCount = finance.length;
        const others = report.items.length - financeAll.length;
        const hidden = Math.max(0, report.notMigratedCount - report.items.length);
        const groups = Object.keys(RESOURCE).map((resource) => ({ resource, items: finance.filter((i) => i.resource === resource) })).filter((g) => g.items.length > 0);
        const unknown = finance.filter((i) => !(i.resource in RESOURCE));
        return (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Quando o DZ23 trouxe o seu financeiro do sistema antigo, alguns registros não puderam vir. Nada foi apagado: o registro antigo continua guardado.
              {report.generatedAt ? ` Relatório de ${dateBr(report.generatedAt.slice(0, 10))}.` : ""}
            </p>
            {financeCount === 0 ? (
              <p role="status" className="flex items-start gap-2 rounded-lg border border-border bg-card p-4 text-sm">
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                Nada ficou para trás: todo o seu financeiro antigo veio para o DZ23.
              </p>
            ) : (
              <p role="status" className="text-sm font-medium">{financeCount === 1 ? "1 registro do financeiro antigo não veio." : `${financeCount.toLocaleString("pt-BR")} registros do financeiro antigo não vieram.`}</p>
            )}
            {groups.map((group) => (
              <section key={group.resource} aria-label={RESOURCE[group.resource]!.label} className="space-y-2">
                <h3 className="text-sm font-semibold">{RESOURCE[group.resource]!.label} ({group.items.length})</h3>
                <ul className="space-y-2">{group.items.map((item) => <Item key={`${item.resource}:${item.id}`} item={item} />)}</ul>
              </section>
            ))}
            {unknown.length > 0 ? <ul className="space-y-2">{unknown.map((item) => <Item key={`${item.resource}:${item.id}`} item={item} />)}</ul> : null}
            {checked.length > 0 ? (
              <section aria-label="Vieram, mas confira" className="space-y-2">
                <h3 className="text-sm font-semibold">Vieram, mas confira ({checked.length})</h3>
                <p className="text-sm text-muted-foreground">Estes registros já estão no DZ23. Não lance de novo: só confira o que o aviso diz.</p>
                <ul className="space-y-2">{checked.map((item) => <CheckedItem key={`${item.resource}:${item.id}`} item={item} />)}</ul>
              </section>
            ) : null}
            {hidden > 0 ? <p className="text-sm text-muted-foreground">E mais {hidden.toLocaleString("pt-BR")} que não cabem nesta lista.</p> : null}
            {others > 0 ? (
              <p className="text-sm text-muted-foreground">
                Há também {others.toLocaleString("pt-BR")} {others === 1 ? "registro" : "registros"} de outras áreas (clientes, produtos, contratos…). Veja em <Link to="/dashboard/configuracoes/importar-dados" className="font-medium underline underline-offset-2">Importar dados</Link>.
              </p>
            ) : null}
          </div>
        );
      })()}
    </ScreenBody>
  );
}
