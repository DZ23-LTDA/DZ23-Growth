import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Quote, QuoteStatus } from "@/types/posAdvanced";

const fmt = (n: number) => `R$ ${n.toFixed(2)}`;

const STATUS_LABEL: Record<QuoteStatus, string> = {
  aberto: "Aberto",
  convertido: "Convertido",
  expirado: "Expirado",
  cancelado: "Cancelado",
};

/**
 * F2-F2: orçamentos do PDV (documentos de venda tipo orçamento, origem PDV). "Converter no caixa"
 * leva o orçamento ao carrinho: a venda é finalizada pelo caixa e o orçamento vira "convertido" com
 * ela. "Cancelar orçamento" não apaga: ele continua no histórico de Vendas.
 * F2-FIX13: converter e cancelar pedem `sales.edit` no servidor — sem a permissão, o botão some.
 */
export function PosQuotesPanel({
  quotes,
  salesCount,
  onConvert,
  onCancel,
  canConvert,
  canCancel,
}: {
  quotes: Quote[];
  salesCount: number;
  onConvert: (quote: Quote) => void;
  onCancel: (quote: Quote) => void;
  canConvert: boolean;
  canCancel: boolean;
}) {
  const companyZone = useCompanyZone();
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Orçamentos</CardTitle></CardHeader>
      <CardContent>
        <p className="text-xs text-muted-foreground mb-3">
          Crie orçamentos do carrinho na aba <strong>Venda</strong> com "Salvar como orçamento". Para converter, leve o orçamento
          ao carrinho e finalize a venda no caixa. Orçamento cancelado continua no histórico de Vendas.
        </p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>#</TableHead>
              <TableHead>Criado</TableHead>
              <TableHead>Cliente</TableHead>
              <TableHead>Total</TableHead>
              <TableHead>Situação</TableHead>
              <TableHead><span className="sr-only">Ações</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {quotes.map((q) => (
              <TableRow key={q.id}>
                <TableCell>{q.number}</TableCell>
                <TableCell>{formatInstant(q.createdAt, companyZone, "completo")}</TableCell>
                <TableCell>{q.clientName ?? "—"}</TableCell>
                <TableCell>{fmt(q.total)}</TableCell>
                <TableCell><Badge variant="outline">{STATUS_LABEL[q.status] ?? q.status}</Badge></TableCell>
                <TableCell className="text-right space-x-2">
                  {q.status === "aberto" && (
                    <>
                      {canConvert && <Button size="sm" variant="outline" onClick={() => onConvert(q)}>Converter no caixa</Button>}
                      {canCancel && <Button size="sm" variant="ghost" onClick={() => onCancel(q)}>Cancelar orçamento</Button>}
                    </>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {quotes.length === 0 && (
              <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground">Sem orçamentos. Total de vendas no histórico: {salesCount}</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
