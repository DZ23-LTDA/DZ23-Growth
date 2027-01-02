import type { ReactNode } from "react";

/** Aviso do estado sobre o cartão e o Pix ligados ao sistema. O texto, a data e a fonte vêm do servidor (catálogo de regras); a tela não escreve regra. */
export interface PaymentNotice {
  uf: string;
  /** Dia na loja (AAAA-MM-DD). */
  day: string;
  message: string;
  source: { label: string; url: string };
}

/** Faixa do aviso; `children` traz o que é de cada tela (uma frase a mais, o botão de dispensar). Só informa: nunca impede de vender ou emitir. */
export function PaymentNoticeStrip({ notices, children }: { notices: readonly PaymentNotice[]; children?: ReactNode }) {
  if (notices.length === 0) return null;
  return (
    <section aria-label="Cartão e Pix na nota" className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm">
      <p className="font-semibold">Cartão e Pix precisam vir ligados ao sistema</p>
      {notices.map((notice) => (
        <p key={notice.uf}>
          {notice.message}{" "}
          <a href={notice.source.url} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2">{`Fonte oficial: ${notice.source.label}`}</a>
        </p>
      ))}
      {children}
    </section>
  );
}
