import { BlocksPanel } from "./BlocksPanel";
import { ReservationsList } from "./ReservationsList";

/** F5-F2 — aba "Reservas e bloqueios": quantidade separada para alguém e quantidade travada por motivo. */
export function HoldsTab() {
  return (
    <div className="space-y-8">
      <section aria-labelledby="estoque-reservas-titulo" className="space-y-3">
        <h2 id="estoque-reservas-titulo" className="text-lg font-semibold">Reservas</h2>
        <ReservationsList />
      </section>
      <section aria-labelledby="estoque-bloqueios-titulo" className="space-y-3">
        <h2 id="estoque-bloqueios-titulo" className="text-lg font-semibold">Bloqueios</h2>
        <BlocksPanel />
      </section>
    </div>
  );
}
