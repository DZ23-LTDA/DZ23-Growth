/**
 * Rota antiga cortada (padrão da F4-L1, também usado pela F5-L1): `410 RESOURCE_MOVED` com o caminho novo em `details.next`,
 * depois do perfil de acesso (quem não pode recebe 403 antes) e antes de ler o corpo ou tocar o banco. Sem dado na resposta.
 */
export class RouteMovedError extends Error {
  readonly code = 'RESOURCE_MOVED';
  readonly statusCode = 410;
  readonly details: { next: string };

  constructor(next: string, message: string) {
    super(message);
    this.name = 'RouteMovedError';
    this.details = { next };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** O `:id` da rota antiga entra no caminho novo só se for um UUID; senão o caminho volta com `:id` (sem ecoar texto livre). */
export function movedPathWithId(template: string, params: unknown): string {
  const raw = params && typeof params === 'object' ? (params as Record<string, unknown>).id : undefined;
  return typeof raw === 'string' && UUID.test(raw) ? template.replace(':id', raw.toLowerCase()) : template;
}
