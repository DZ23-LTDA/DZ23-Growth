// Geocoding via Nominatim (gratuito, sujeito a política de uso).
// Não fazemos requests automáticos em massa.
import { fetchWithTimeout } from "@/lib/publicApiCache";

export interface GeoPoint {
  latitude: number;
  longitude: number;
  displayName: string;
}

export async function geocodeAddress(query: string): Promise<GeoPoint | null> {
  const q = encodeURIComponent(query.trim());
  if (!q) return null;
  const res = await fetchWithTimeout(
    `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1`,
    { headers: { "Accept-Language": "pt-BR" } },
    8000,
  );
  if (!res?.ok) return null;
  const json = (await res.json()) as Array<{ lat: string; lon: string; display_name: string }>;
  const r = json[0];
  if (!r) return null;
  return { latitude: Number(r.lat), longitude: Number(r.lon), displayName: r.display_name };
}

export function openMapsExternal(query: string): void {
  const q = encodeURIComponent(query);
  window.open(`https://www.openstreetmap.org/search?query=${q}`, "_blank", "noopener,noreferrer");
}
