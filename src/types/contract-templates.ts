/**
 * Contratos — biblioteca de modelos.
 * Contratos TypeScript preparatórios para a API futura.
 */

export type ContractCategoryId =
  | "empresarial"
  | "trabalho"
  | "prestacao-servicos"
  | "financeiro"
  | "imobiliario"
  | "lgpd"
  | "rh"
  | "juridico"
  | "procuracoes"
  | "saude"
  | "tecnologia"
  | "comercial"
  | "consumidor"
  | "administrativo";

export interface ContractCategory {
  id: ContractCategoryId;
  label: string;
  description: string;
  color: string; // tailwind bg-* class fragment (e.g. "emerald")
}

export type ContractVariableType = "text" | "number" | "date" | "currency" | "email" | "cpfcnpj";

export interface ContractVariable {
  key: string; // used as {{key}} in body
  label: string;
  type: ContractVariableType;
  required?: boolean;
  default?: string;
  hint?: string;
}

export type TemplateVisibility = "publico" | "empresa" | "privado";

export interface ContractTemplateSection {
  id: string;
  title: string;
  body: string;
}

export interface ContractTemplate {
  id: string;
  category: ContractCategoryId;
  title: string;
  summary: string;
  tags: string[];
  variables: ContractVariable[];
  sections: ContractTemplateSection[];
  version: string;
  updatedAt: string;
  author: string;
  visibility: TemplateVisibility;
  official: boolean;
}

export const CONTRACT_CATEGORIES: ContractCategory[] = [
  { id: "empresarial",         label: "Empresarial",           description: "Sociedade, acordo de sócios, participação.",     color: "sky" },
  { id: "trabalho",            label: "Trabalho",              description: "CLT, estágio, aprendiz, PJ.",                    color: "indigo" },
  { id: "prestacao-servicos",  label: "Prestação de Serviços", description: "Consultoria, freelancer, manutenção.",           color: "emerald" },
  { id: "financeiro",          label: "Financeiro",            description: "Mútuo, confissão de dívida, garantia.",          color: "amber" },
  { id: "imobiliario",         label: "Imobiliário",           description: "Locação, compra e venda, corretagem.",           color: "orange" },
  { id: "lgpd",                label: "LGPD",                  description: "Termos, operador, encarregado.",                 color: "rose" },
  { id: "rh",                  label: "RH",                    description: "Códigos, políticas internas, benefícios.",       color: "violet" },
  { id: "juridico",            label: "Jurídico",              description: "Honorários advocatícios, mediação.",             color: "slate" },
  { id: "procuracoes",         label: "Procurações",           description: "Ad negotia, ad judicia, específicas.",           color: "zinc" },
  { id: "saude",               label: "Saúde",                 description: "Consentimento, prestação clínica.",              color: "teal" },
  { id: "tecnologia",          label: "Tecnologia",            description: "SaaS, licenciamento, NDA, desenvolvimento.",     color: "cyan" },
  { id: "comercial",           label: "Comercial",             description: "Representação, distribuição, fornecimento.",     color: "lime" },
  { id: "consumidor",          label: "Consumidor",            description: "Adesão, CDC, garantia estendida.",               color: "yellow" },
  { id: "administrativo",      label: "Administrativo",        description: "Convênio, termo de cooperação.",                 color: "stone" },
];
