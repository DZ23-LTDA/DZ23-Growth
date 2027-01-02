import { useState } from "react";

import { Button } from "@/components/ui/button";
import { PaymentNoticeStrip, type PaymentNotice } from "@/features/fiscal/PaymentNoticeStrip";

import { posPaymentNoticeStorageKey } from "./storage-keys";

const readDay = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

/** O aviso do cartão e do Pix no caixa: aparece uma vez por dia neste aparelho, até "Entendi". A venda continua com ele na tela. */
export function DailyPaymentNotice({ companyId, notices }: { companyId: string; notices: readonly PaymentNotice[] }) {
  const key = posPaymentNoticeStorageKey(companyId);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const day = notices.map((notice) => notice.day).sort().at(-1);
  const seen = `${companyId}:${day}`;
  if (!day || dismissed === seen || readDay(key) === day) return null;
  const dismiss = () => {
    try {
      window.localStorage.setItem(key, day);
    } catch {
      // Armazenamento indisponível (modo privado): o aviso volta quando a tela abrir de novo.
    }
    setDismissed(seen);
  };
  return (
    <PaymentNoticeStrip notices={notices}>
      <p>A venda não para por causa deste aviso.</p>
      <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" onClick={dismiss}>Entendi</Button>
    </PaymentNoticeStrip>
  );
}
