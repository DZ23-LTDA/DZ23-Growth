/** Marca da senha conferida no login: se for outra depois que a sessão nasce, a sessão não vale. */
export function passwordMark(passwordVersion: number, status: string): string {
  return `${passwordVersion}:${status}`;
}
