import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Client } from "@/types/sofia";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";

const uid = () => Math.random().toString(36).slice(2, 10);

interface State {
  clients: Client[];
  create: (data: Omit<Client, "id" | "createdAt">) => Client;
  update: (id: string, patch: Partial<Client>) => void;
  remove: (id: string) => void;
}

const devSeed: Client[] = [
  {
    id: uid(),
    name: "Marina Costa",
    phone: "+55 11 98123-4501",
    email: "marina@auroraclinics.com",
    company: "Aurora Clinics",
    city: "São Paulo",
    status: "Lead",
    tags: ["whatsapp", "meta-ads"],
    createdAt: new Date().toISOString(),
  },
  {
    id: uid(),
    name: "Rafael Pires",
    phone: "+55 21 99744-1188",
    email: "rafael@nexosolar.com",
    company: "Nexo Solar",
    city: "Rio de Janeiro",
    status: "Ativo",
    tags: ["instagram"],
    createdAt: new Date().toISOString(),
  },
  {
    id: uid(),
    name: "Bianca Torres",
    phone: "+55 31 99211-7708",
    email: "bianca@vertice.edu.br",
    company: "Vértice Educação",
    city: "Belo Horizonte",
    status: "Ativo",
    tags: ["proposta"],
    createdAt: new Date().toISOString(),
  },
];

export const useContactsStore = create<State>()(
  persist(
    (set) => ({
      clients: runtime.LOAD_DEV_FIXTURES ? devSeed : [],
      create: (data) => {
        const client: Client = { ...data, id: uid(), createdAt: new Date().toISOString() };
        set((s) => ({ clients: [client, ...s.clients] }));
        return client;
      },
      update: (id, patch) =>
        set((s) => ({ clients: s.clients.map((c) => (c.id === id ? { ...c, ...patch } : c)) })),
      remove: (id) => set((s) => ({ clients: s.clients.filter((c) => c.id !== id) })),
    }),
    { name: "sofia.contacts", storage: tenantStorage },
  ),
);

registerTenantStore(useContactsStore);
