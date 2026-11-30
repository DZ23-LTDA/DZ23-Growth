import { useQuery } from "@tanstack/react-query";
import { listHolidays } from "@/services/public-apis/holidays.service";

export function useHolidays(year: number = new Date().getFullYear()) {
  return useQuery({
    queryKey: ["public-api", "holidays", year],
    queryFn: () => listHolidays(year),
    staleTime: 1000 * 60 * 60 * 24,
    retry: 1,
  });
}
