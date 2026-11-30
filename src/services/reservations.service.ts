/**
 * Reservation service — keeps stock virtually held while a sale is suspended
 * or while a quote is open. Pages should call these helpers from PDV flows.
 */
import { useReservationsStore, type ReservationItem, type ReservationKind } from "@/stores/reservationsStore";

const store = () => useReservationsStore.getState();

export const reservationsService = {
  reserve(refId: string, kind: ReservationKind, items: ReservationItem[], note?: string) {
    if (!items.length) return;
    store().reserve(refId, kind, items, note);
  },
  release(refId: string) {
    return store().release(refId);
  },
  reservedFor(productId: string) {
    return store().reservedFor(productId);
  },
  list() {
    return store().all();
  },
};
