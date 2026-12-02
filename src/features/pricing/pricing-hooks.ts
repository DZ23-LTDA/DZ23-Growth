import { useQuery } from "@tanstack/react-query";

import { listCatalogCategories, listCatalogItems } from "@/features/catalog/api";
import { useTenant } from "@/hooks/useTenant";

/**
 * F2-G4 — ganchos e formatos comuns dos painéis de Configurações › Vendas (fora de
 * `pricing-ui.tsx` para o recarregamento rápido do Vite, que exige arquivo só com componentes).
 */

export function usePricingCompanyId(): string {
  const { tenant } = useTenant();
  return tenant?.company?.id ?? "";
}

/** "2026-12-01" → "01/12/2026". */
export function formatDateBR(iso: string | undefined): string {
  if (!iso) return "";
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

/** "01/12/2026 a 31/12/2026", "A partir de 01/12/2026", "Até 31/12/2026" ou "Sem prazo". */
export function validityText(from?: string, to?: string): string {
  if (from && to) return `${formatDateBR(from)} a ${formatDateBR(to)}`;
  if (from) return `A partir de ${formatDateBR(from)}`;
  if (to) return `Até ${formatDateBR(to)}`;
  return "Sem prazo";
}

/**
 * Nomes dos itens e categorias do catálogo para mostrar regra e tabela por nome. Sem acesso ao
 * catálogo (perfil sem produtos: ver) ou com erro, os mapas ficam vazios e a tela mostra o texto
 * genérico — nunca um id.
 */
export function useCatalogNames(enabled = true) {
  const companyId = usePricingCompanyId();
  const items = useQuery({
    queryKey: ["catalog", companyId, "items", { pageSize: 200, origem: "precos-nomes" }],
    queryFn: () => listCatalogItems({ pageSize: 200 }),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  const categories = useQuery({
    queryKey: ["catalog", companyId, "categories"],
    queryFn: listCatalogCategories,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  return {
    itemName: (id: string | undefined) => (id ? items.data?.items.find((item) => item.id === id)?.name : undefined),
    categories: categories.data ?? [],
    categoryName: (id: string | undefined) => (id ? categories.data?.find((category) => category.id === id)?.name : undefined),
  };
}

