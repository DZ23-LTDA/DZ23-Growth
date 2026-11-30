import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export type ReservationKind = "suspended" | "quote";

export interface ReservationItem {
  productId: string;
  quantity: number;
}

export interface Reservation {
  refId: string;
  kind: ReservationKind;
  items: ReservationItem[];
  createdAt: string;
  note?: string;
}

interface State {
  reservations: Record<string, Reservation>;
  reserve: (refId: string, kind: ReservationKind, items: ReservationItem[], note?: string) => void;
  release: (refId: string) => Reservation | null;
  reservedFor: (productId: string) => number;
  all: () => Reservation[];
}

export const useReservationsStore = create<State>()(
  persist(
    (set, get) => ({
      reservations: {},
      reserve: (refId, kind, items, note) =>
        set((s) => ({
          reservations: {
            ...s.reservations,
            [refId]: { refId, kind, items, note, createdAt: new Date().toISOString() },
          },
        })),
      release: (refId) => {
        const r = get().reservations[refId] ?? null;
        if (!r) return null;
        set((s) => {
          const { [refId]: _, ...rest } = s.reservations;
          return { reservations: rest };
        });
        return r;
      },
      reservedFor: (productId) =>
        Object.values(get().reservations).reduce(
          (acc, r) => acc + r.items.filter((i) => i.productId === productId).reduce((a, i) => a + i.quantity, 0),
          0,
        ),
      all: () => Object.values(get().reservations),
    }),
    { name: "sofia.pos.reservations", storage: tenantStorage, version: 1 },
  ),
);

registerTenantStore(useReservationsStore);
