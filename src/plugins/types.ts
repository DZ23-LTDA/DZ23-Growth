import type { ComponentType } from "react";

export interface SofiaSkill {
  id: string;
  name: string;
  description: string;
  category: "vertical" | "horizontal";
  vendor: string;
  installed: boolean;
  routes?: { path: string; component: ComponentType }[];
  toolRefs?: string[];
  promptRefs?: string[];
}
