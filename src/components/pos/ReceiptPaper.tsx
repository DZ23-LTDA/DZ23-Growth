import { formatCents, formatQty, METHOD_LABEL } from "@/features/pos/format";
import type { PosReceipt } from "@/features/pos/api";
import { formatInstant } from "@/lib/instante";

import { isSecondCopy, saleNumber, SECOND_COPY } from "./receiptText";

/** `name`: texto livre (nome de pessoa ou de caixa) quebra linha; valor em dinheiro, nunca. */
function Row({ label, value, strong = false, name = false }: { label: string; value: string; strong?: boolean; name?: boolean }) {
  return <div className={`rcpt-linha${strong ? " rcpt-forte" : ""}`}><dt>{label}</dt><dd className={name ? "rcpt-nome" : undefined}>{value}</dd></div>;
}

export interface ReceiptPaperProps {
  receipt: PosReceipt & { pendingSend?: boolean };
  /** Via que está saindo (ou a última que saiu); 0 = ainda não foi impresso. */
  copy: number;
  paper: "80mm" | "58mm" | "a4";
}

/** O comprovante como sai no papel. Só mostra o que veio pronto; a hora é a da empresa, qualquer que seja o relógio do computador. */
export function ReceiptPaper({ receipt, copy, paper }: ReceiptPaperProps) {
  const { company } = receipt;
  const at = (value: string | null) => formatInstant(value, receipt.timeZone, "data-hora");
  return (
    <article className={`rcpt rcpt-${paper}`} aria-label="Comprovante da venda">
      <header className="rcpt-centro">
        <h2>{company.name}</h2>
        {company.legalName && company.legalName !== company.name ? <p>{company.legalName}</p> : null}
        {company.unit ? <p>{company.unit}</p> : null}
        {company.document ? <p>{`CNPJ ${company.document}`}</p> : null}
        {company.address ? <p>{company.address}</p> : null}
        {company.phone ? <p>{company.phone}</p> : null}
        <p className="rcpt-selo">NÃO É DOCUMENTO FISCAL</p>
        {isSecondCopy(copy) ? <p className="rcpt-selo">{SECOND_COPY}</p> : null}
        {receipt.canceled ? <p className="rcpt-selo">VENDA CANCELADA</p> : null}
        {receipt.pendingSend ? <p className="rcpt-selo">Venda ainda não enviada</p> : null}
      </header>
      <dl className="rcpt-bloco">
        <Row label="Venda" value={saleNumber(receipt.saleId)} />
        <Row label="Data" value={at(receipt.soldAt)} />
        {receipt.terminal ? <Row label="Caixa" value={receipt.terminal} name /> : null}
        {receipt.operator ? <Row label="Operador" value={receipt.operator} name /> : null}
        {receipt.vendor ? <Row label="Vendedor" value={receipt.vendor} name /> : null}
        {receipt.client ? <Row label="Cliente" value={receipt.client.name} name /> : null}
        {receipt.client?.document ? <Row label="Documento" value={receipt.client.document} /> : null}
      </dl>
      <ul className="rcpt-bloco" aria-label="Itens da venda">
        {receipt.items.map((item, index) => (
          <li key={index} className="rcpt-item">
            <p>{item.name}</p>
            <div className="rcpt-linha"><span>{`${formatQty(item.qtyMilli)} × ${formatCents(item.unitPriceCents)}`}</span><span>{formatCents(item.totalCents)}</span></div>
            {item.discountCents > 0 ? <p>{`Desconto no item: -${formatCents(item.discountCents)}`}</p> : null}
          </li>
        ))}
      </ul>
      <dl className="rcpt-bloco">
        <Row label="Subtotal" value={formatCents(receipt.subtotalCents)} />
        {receipt.discountCents > 0 ? <Row label="Desconto" value={`-${formatCents(receipt.discountCents)}`} /> : null}
        <Row label="TOTAL" value={formatCents(receipt.totalCents)} strong />
      </dl>
      <dl className="rcpt-bloco">
        {receipt.payments.map((payment, index) => (
          <Row key={index} label={`${METHOD_LABEL[payment.method]}${payment.installments && payment.installments > 1 ? ` em ${payment.installments}x` : ""}`} value={formatCents(payment.amountCents)} />
        ))}
        {receipt.changeCents > 0 ? <Row label="Troco" value={formatCents(receipt.changeCents)} strong /> : null}
      </dl>
      {receipt.observations ? <p className="rcpt-bloco">{`Obs.: ${receipt.observations}`}</p> : null}
      {receipt.canceled ? <p className="rcpt-bloco">{`Cancelada em ${at(receipt.canceled.at)}${receipt.canceled.reason ? `: ${receipt.canceled.reason}` : ""}`}</p> : null}
      <p className="rcpt-bloco rcpt-centro">Comprovante de venda. Não substitui a nota fiscal.</p>
    </article>
  );
}
