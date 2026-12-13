/**
 * F4-I1: dispara o download de um arquivo fiscal a partir do link assinado de prazo curto que o servidor gerou (G1).
 * Um ponto só, para o teste trocar por um espião sem navegar de verdade.
 */
export function triggerDownload(url: string, filename: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener noreferrer";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}
