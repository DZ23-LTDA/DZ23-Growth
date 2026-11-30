import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { fetchWeather } from "@/services/public-apis/weather.service";

export function useWeather() {
  return useMutation({
    mutationFn: (city: string) => fetchWeather(city),
    onSuccess: (res) => {
      if (!res) toast.error("Cidade não encontrada ou clima indisponível.");
    },
    onError: () => toast.error("Falha ao consultar clima."),
  });
}
