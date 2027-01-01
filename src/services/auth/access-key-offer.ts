/*
 * Quem precisou comprovar o e-mail antes de criar a chave de acesso recebe o convite uma vez na volta. A lembrança
 * fica só neste navegador; abrindo o link em outro aparelho, o caminho é Segurança da conta.
 */
const KEY = "dz23.access-key.after-proof";

export const accessKeyOffer = {
  remember: (email: string) => localStorage.setItem(KEY, email.trim().toLowerCase()),
  isFor: (email: string) => localStorage.getItem(KEY) === email.trim().toLowerCase(),
  forget: () => localStorage.removeItem(KEY),
};
