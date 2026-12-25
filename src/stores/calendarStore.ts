import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";

export type AppointmentStatus = "agendado" | "confirmado" | "concluido" | "cancelado" | "faltou";
export type AppointmentType = "reuniao" | "demo" | "ligacao" | "visita" | "servico" | "outro";
export type AppointmentOrigin = "manual" | "crm" | "inbox" | "tarefa" | "modulo";

export interface Appointment {
  id: string;
  title: string;
  clientId?: string;
  productId?: string;
  dealId?: string;
  professional: string;
  professionalId: string;
  startAt: string;
  durationMin: number;
  status: AppointmentStatus;
  type?: AppointmentType;
  origin?: AppointmentOrigin;
  notes?: string;
}

const uid = () => Math.random().toString(36).slice(2, 10);

interface State {
  items: Appointment[];
  create: (a: Omit<Appointment, "id">) => Appointment;
  update: (id: string, patch: Partial<Appointment>) => void;
  remove: (id: string) => void;
  setStatus: (id: string, status: AppointmentStatus) => void;
}

/** Demonstração: dia fixo (dado sintético, sem empresa), na hora de Brasília. */
const todayAt = (hour: number) => `2026-12-01T${String(hour + 3).padStart(2, "0")}:00:00.000Z`;

const devSeed: Appointment[] = [
  { id: uid(), title: "Reunião comercial", professional: "Marina", professionalId: "dev-marina", startAt: todayAt(10), durationMin: 60, status: "confirmado" },
  { id: uid(), title: "Demo do produto", professional: "Rafael", professionalId: "dev-rafael", startAt: todayAt(14), durationMin: 45, status: "agendado" },
  { id: uid(), title: "Onboarding cliente", professional: "Bianca", professionalId: "dev-bianca", startAt: todayAt(16), durationMin: 30, status: "agendado" },
];

export const useCalendarStore = create<State>()(
  persist(
    (set) => ({
      items: runtime.LOAD_DEV_FIXTURES ? devSeed : [],
      create: (a) => {
        const ap: Appointment = { ...a, id: uid() };
        set((s) => ({ items: [...s.items, ap] }));
        return ap;
      },
      update: (id, patch) =>
        set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) })),
      remove: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
      setStatus: (id, status) =>
        set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, status } : i)) })),
    }),
    { name: "sofia.calendar", storage: tenantStorage },
  ),
);

registerTenantStore(useCalendarStore);
