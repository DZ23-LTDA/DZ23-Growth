const OPEN_FOOD_FACTS_BASE_URL = 'https://world.openfoodfacts.org';
const MAX_RESPONSE_BYTES = 256 * 1024;

export type BarcodeLookupResult = {
  code: string;
  found: boolean;
  name?: string;
  brands?: string;
  provider: 'open_food_facts';
  sourceUrl: string;
};

export class PublicLookupError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode: number) {
    super(message);
    this.name = 'PublicLookupError';
  }
}

export function normalizeGtin(input: string): string {
  const code = input.replace(/\D/gu, '');
  if (![8, 12, 13, 14].includes(code.length) || !hasValidGtinChecksum(code)) {
    throw new PublicLookupError('BARCODE_INVALID', 'Código de barras inválido. Confira os dígitos e tente novamente.', 400);
  }
  return code;
}

export async function lookupOpenFoodFacts(
  input: string,
  options: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<BarcodeLookupResult> {
  const code = normalizeGtin(input);
  const sourceUrl = `${OPEN_FOOD_FACTS_BASE_URL}/product/${code}`;
  const url = new URL(`/api/v2/product/${encodeURIComponent(code)}`, OPEN_FOOD_FACTS_BASE_URL);
  url.searchParams.set('fields', 'code,product_name,brands');
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      headers: { accept: 'application/json', 'user-agent': 'DZ23/1.0 (https://dz23.com.br; suporte@dz23.com.br)' },
      redirect: 'error',
      signal,
    });
  } catch {
    if (timeout.aborted) throw new PublicLookupError('BARCODE_PROVIDER_TIMEOUT', 'O catálogo demorou para responder. Tente novamente.', 504);
    throw new PublicLookupError('BARCODE_PROVIDER_UNAVAILABLE', 'O catálogo está temporariamente indisponível.', 502);
  }
  if (response.status === 404) return { code, found: false, provider: 'open_food_facts', sourceUrl };
  if (response.status === 429) throw new PublicLookupError('BARCODE_PROVIDER_RATE_LIMITED', 'O limite temporário do catálogo foi atingido. Tente novamente mais tarde.', 429);
  if (!response.ok) throw new PublicLookupError('BARCODE_PROVIDER_UNAVAILABLE', 'O catálogo está temporariamente indisponível.', 502);
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidProviderResponse();
  }
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BYTES) throw invalidProviderResponse();
  let payload: { status?: unknown; product?: { code?: unknown; product_name?: unknown; brands?: unknown } };
  try { payload = JSON.parse(raw) as typeof payload; } catch { throw invalidProviderResponse(); }
  if (payload.status === 0 || !payload.product) return { code, found: false, provider: 'open_food_facts', sourceUrl };
  const providerCode = typeof payload.product.code === 'string' ? payload.product.code.replace(/\D/gu, '') : code;
  if (providerCode && providerCode.padStart(14, '0') !== code.padStart(14, '0')) throw invalidProviderResponse();
  const name = safeText(payload.product.product_name, 240);
  const brands = safeText(payload.product.brands, 240);
  return {
    code,
    found: Boolean(name || brands),
    ...(name ? { name } : {}),
    ...(brands ? { brands } : {}),
    provider: 'open_food_facts',
    sourceUrl,
  };
}

function safeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  }).join('').replace(/\s+/gu, ' ').trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

function hasValidGtinChecksum(code: string): boolean {
  const digits = code.split('').map(Number);
  const check = digits.pop();
  if (check === undefined) return false;
  digits.reverse();
  const sum = digits.reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

function invalidProviderResponse(): PublicLookupError {
  return new PublicLookupError('BARCODE_PROVIDER_RESPONSE_INVALID', 'O catálogo retornou uma resposta inválida.', 502);
}
