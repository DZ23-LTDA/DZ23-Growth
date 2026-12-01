export interface PaginaPublica {
  rota: string;
  arquivo: string;
  titulo: string;
  descricao: string;
}

export const ORIGEM_PUBLICA: string;
export const PAGINAS_PUBLICAS: readonly PaginaPublica[];
export function urlCanonica(rota: string): string;
export function comMetadadosProprios(html: string, pagina: Pick<PaginaPublica, "rota" | "titulo" | "descricao">): string;
export const DIAS_GRATIS: number;
