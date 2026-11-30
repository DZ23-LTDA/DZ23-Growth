import { create } from "zustand";
import { getPublicEnv } from "@/lib/env";

interface WhiteLabelState {
  brandName: string;
  workspace: string;
  accent: string;
  setBrandName: (brandName: string) => void;
  setWorkspace: (workspace: string) => void;
  setAccent: (accent: string) => void;
}

export const useWhiteLabel = create<WhiteLabelState>((set) => ({
  brandName: getPublicEnv().appName,
  workspace: "Growth Command Center",
  accent: "Teal premium",
  setBrandName: (brandName) => set({ brandName }),
  setWorkspace: (workspace) => set({ workspace }),
  setAccent: (accent) => set({ accent }),
}));