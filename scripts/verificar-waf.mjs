/**
 * Confere de fora se os endereços públicos estão atrás do WAF (docs/security/waf.md). Só leitura: dois GET por endereço.
 * Uso: node scripts/verificar-waf.mjs https://app... https://api... [--origem http://IP]
 */
const args = process.argv.slice(2);
const originIndex = args.indexOf("--origem");
const origin = originIndex >= 0 ? args.splice(originIndex, 2)[1] : undefined;
if (args.length === 0 || args.some((url) => !url.startsWith("https://")) || (originIndex >= 0 && !origin)) {
  console.error("Uso: node scripts/verificar-waf.mjs https://app... https://api... [--origem http://IP]");
  process.exit(2);
}

const get = (url) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
const failures = [];

for (const base of args) {
  try {
    const plain = await get(base);
    if (!plain.headers.has("cf-ray") && !/cloudflare|sucuri|akamai|cloudfront/iu.test(plain.headers.get("server") ?? "")) {
      failures.push(`${base}: a resposta não passou por um provedor de proteção.`);
    }
    const probe = new URL("/", base);
    probe.searchParams.set("teste", "<script>alert(1)</script>");
    const blocked = await get(probe);
    if (![403, 406].includes(blocked.status)) failures.push(`${base}: o pedido de teste não foi barrado (${blocked.status}).`);
  } catch (error) {
    failures.push(`${base}: sem resposta (${error instanceof Error ? error.name : "erro"}).`);
  }
}

if (origin) {
  try {
    const direct = await get(origin);
    failures.push(`O servidor responde direto, sem passar pela proteção (${direct.status}).`);
  } catch {
    // Recusado ou sem resposta: é o esperado.
  }
}

for (const failure of failures) console.error(`FALHA ${failure}`);
if (failures.length > 0) process.exit(1);
console.log("Os endereços estão atrás da proteção e o pedido de teste foi barrado.");
if (!origin) console.log("Acesso direto ao servidor não conferido (use --origem).");
