/* Sugestão de nome para a chave de acesso, pelo lugar onde o navegador diz que ela foi salva. */
export type SavedOn = { attachment?: string; transports?: readonly string[] };

/** Como a pessoa chama o aparelho em que está: entra nos textos ("neste celular"). */
export function deviceWord(userAgent = navigator.userAgent): "celular" | "tablet" | "computador" {
  if (/iPad|Tablet/u.test(userAgent) || (/Android/u.test(userAgent) && !/Mobile/u.test(userAgent))) return "tablet";
  return /Android|iPhone|Mobile/u.test(userAgent) ? "celular" : "computador";
}

function thisDevice(userAgent: string): string {
  if (/iPad|Tablet/u.test(userAgent)) return "Tablet";
  if (/Android|iPhone|Mobile/u.test(userAgent)) return "Celular";
  if (/Windows/u.test(userAgent)) return "Computador com Windows";
  if (/Macintosh|Mac OS/u.test(userAgent)) return "Mac";
  return "Computador";
}

/** Outro aparelho (o celular pelo QR code) ou este; nunca repete um nome que já está na lista. */
export function suggestPasskeyName(saved: SavedOn, existing: readonly string[], userAgent = navigator.userAgent): string {
  const transports = saved.transports ?? [];
  const elsewhere = saved.attachment === "cross-platform";
  const securityKey = elsewhere && !transports.includes("hybrid") && (transports.includes("usb") || transports.includes("nfc"));
  const base = securityKey ? "Chave de segurança" : elsewhere ? "Celular" : thisDevice(userAgent);
  const taken = new Set(existing.map((name) => name.trim().toLowerCase()));
  let name = base;
  for (let count = 2; taken.has(name.toLowerCase()); count += 1) name = `${base} ${count}`;
  return name;
}
