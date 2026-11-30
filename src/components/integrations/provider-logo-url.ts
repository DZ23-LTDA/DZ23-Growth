const PROVIDER_DOMAINS: Record<string, string> = {
  google_workspace: "google.com",
  evolution: "whatsapp.com",
  meta_whatsapp: "whatsapp.com",
  stripe: "stripe.com",
  resend: "resend.com",
  ollama_cloud: "ollama.com",
  focus_nfe: "focusnfe.com.br",
  deepseek: "deepseek.com",
};

export function buildProviderLogoUrl(providerId: string, publishableKey: string): string | null {
  const domain = PROVIDER_DOMAINS[providerId];
  const key = publishableKey.trim();
  if (!domain || !key.startsWith("pk_")) return null;

  const query = new URLSearchParams({
    token: key,
    size: "88",
    format: "png",
    retina: "true",
    fallback: "404",
  });
  return `https://img.logo.dev/${domain}?${query.toString()}`;
}
