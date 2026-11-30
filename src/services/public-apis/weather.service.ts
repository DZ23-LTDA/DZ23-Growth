// Open-Meteo — clima gratuito, sem chave
import { fetchWithTimeout, getCachedPublicApiResult, setCachedPublicApiResult } from "@/lib/publicApiCache";
import type { WeatherResult } from "@/types/publicApis";

const TTL_MIN = 60;

const WX: Record<number, string> = {
  0: "Céu limpo",
  1: "Predomínio de sol",
  2: "Parcialmente nublado",
  3: "Nublado",
  45: "Neblina",
  48: "Neblina com geada",
  51: "Garoa fraca",
  53: "Garoa",
  55: "Garoa intensa",
  61: "Chuva fraca",
  63: "Chuva",
  65: "Chuva forte",
  71: "Neve fraca",
  80: "Pancadas de chuva",
  95: "Tempestade",
};

export async function geocodeCity(city: string): Promise<{ name: string; latitude: number; longitude: number } | null> {
  const q = encodeURIComponent(city.trim());
  if (!q) return null;
  const cacheKey = `geo:${q.toLowerCase()}`;
  const cached = getCachedPublicApiResult<{ name: string; latitude: number; longitude: number }>(cacheKey);
  if (cached) return cached;
  const res = await fetchWithTimeout(
    `https://geocoding-api.open-meteo.com/v1/search?name=${q}&count=1&language=pt&format=json`,
  );
  if (!res?.ok) return null;
  const json = (await res.json()) as { results?: Array<{ name: string; latitude: number; longitude: number }> };
  const r = json.results?.[0];
  if (!r) return null;
  const out = { name: r.name, latitude: r.latitude, longitude: r.longitude };
  setCachedPublicApiResult(cacheKey, out, 60 * 24 * 30);
  return out;
}

export async function fetchWeather(city: string): Promise<WeatherResult | null> {
  const cacheKey = `weather:${city.toLowerCase().trim()}`;
  const cached = getCachedPublicApiResult<WeatherResult>(cacheKey);
  if (cached) return cached;
  const geo = await geocodeCity(city);
  if (!geo) return null;
  const res = await fetchWithTimeout(
    `https://api.open-meteo.com/v1/forecast?latitude=${geo.latitude}&longitude=${geo.longitude}&current_weather=true`,
  );
  if (!res?.ok) return null;
  const json = (await res.json()) as { current_weather?: { temperature: number; windspeed: number; weathercode: number } };
  const cw = json.current_weather;
  if (!cw) return null;
  const out: WeatherResult = {
    city: geo.name,
    latitude: geo.latitude,
    longitude: geo.longitude,
    temperatureC: cw.temperature,
    windKmh: cw.windspeed,
    weatherCode: cw.weathercode,
    summary: WX[cw.weathercode] ?? "—",
    provider: "open-meteo",
  };
  setCachedPublicApiResult(cacheKey, out, TTL_MIN);
  return out;
}
