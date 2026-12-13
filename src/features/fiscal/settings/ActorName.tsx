import { ACTOR_NAME_UNAVAILABLE, useActorNames } from "./actor-names";

/** Nome de quem fez; sem nome, o identificador em tom discreto (com a razão no `title`). */
export function ActorName({ id }: { id: string }) {
  const { nameOf } = useActorNames();
  const name = nameOf(id);
  return name ? <>{name}</> : <span title={ACTOR_NAME_UNAVAILABLE} className="text-muted-foreground">{id}</span>;
}

/**
 * Quem agiu: o nome que o servidor já devolveu (FIX-O8, só o nome de exibição) ou, sem ele, o mecanismo antigo
 * ({@link ActorName}: lista de pessoas da empresa, sessão ou identificador). A lista de pessoas só é pedida no segundo caso.
 */
export function ActorLabel({ name, id }: { name?: string | null | undefined; id: string }) {
  const given = name?.trim();
  return given ? <>{given}</> : <ActorName id={id} />;
}
