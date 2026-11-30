/**
 * Utilitários de mascaramento. NUNCA expor secret real.
 */

export function maskSecret(fingerprint: string, tail = 4): string {
  const clean = fingerprint.slice(-tail).padStart(tail, "•");
  return `••••••••${clean}`;
}

/** Handler para botões copiar em mock — nunca copia valor real. */
export function neverCopyRealSecret(): void {
  throw new Error(
    "Secrets reais não são expostos no frontend. Faça a rotação/consulta pelo backend.",
  );
}
