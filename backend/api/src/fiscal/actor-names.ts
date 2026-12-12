/**
 * F4-SRV-TELAS (C2): nome de quem fez cada evento e cada envio da nota fiscal, para a linha do tempo.
 *
 * Só o NOME DE EXIBIÇÃO do usuário (perfil), pelo mesmo resolvedor da trilha de auditoria (`userDisplayNameResolver`):
 * nunca e-mail nem outro dado. LGPD: usuário removido/anonimizado não tem nome (o resolvedor devolve `null`), e um "nome"
 * que é um e-mail não é mostrado. O sistema (worker, emissão automática) não tem nome de pessoa.
 */

export type FiscalActorNameResolver = (actorIds: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

export interface FiscalActorRef {
  actorId: string;
  /** Ausente = descobre pelo id (`sistema:*` é sistema). */
  actorKind?: 'pessoa' | 'sistema';
}

const isSystem = (ref: FiscalActorRef) => ref.actorKind === 'sistema' || ref.actorId.startsWith('sistema');

/** Nome de exibição de cada ator; falha do resolvedor vira "sem nome" (a linha do tempo continua legível). */
export async function fiscalActorNames(resolver: FiscalActorNameResolver | undefined, refs: readonly FiscalActorRef[]): Promise<(ref: FiscalActorRef) => string | null> {
  const people = [...new Set(refs.filter((ref) => !isSystem(ref) && ref.actorId !== '').map((ref) => ref.actorId))];
  let names: ReadonlyMap<string, string | null> = new Map();
  if (resolver && people.length > 0) {
    try {
      names = await resolver(people);
    } catch {
      names = new Map();
    }
  }
  return (ref) => {
    if (isSystem(ref)) return null;
    const name = names.get(ref.actorId)?.trim() ?? '';
    return name !== '' && !name.includes('@') ? name.slice(0, 120) : null;
  };
}
