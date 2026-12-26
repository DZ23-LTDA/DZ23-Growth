/** FIX-J2: o que aparece no lugar de um nome ou valor que o perfil da pessoa não deixa ver. */
export const RESTRICTED = "Restrito ao seu perfil";

/** Frase inteira: diz o que falta e o que fazer. `what` começa com minúscula ("você não vê os produtos"). */
export function restrictedText(what: string): string {
  return `${RESTRICTED}: ${what}. Peça acesso a quem administra a empresa.`;
}
