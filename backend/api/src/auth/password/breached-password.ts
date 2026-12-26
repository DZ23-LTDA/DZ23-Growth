import { createHash } from 'node:crypto';

import { DefaultPasswordHashPolicy } from './password-hash.policy.js';

import type { FastifyInstance } from 'fastify';
import type { PasswordHashPolicyDecision, PasswordHashPolicyInput } from './password.types.js';

/*
 * Senha que já apareceu em vazamento não é aceita no cadastro, no convite, na troca nem na recuperação.
 *
 * A consulta é por k-anonimato: só os 5 primeiros caracteres do SHA-1 saem daqui; a resposta traz centenas de
 * finais e a comparação é feita neste servidor. A senha, o hash inteiro e o e-mail nunca saem. Se o serviço não
 * responde, vale a lista local: a pessoa não fica sem conseguir trocar a senha por causa de terceiro.
 */
export interface BreachedPasswordChecker {
  isBreached(password: string): Promise<boolean>;
}

/** Recebe o prefixo e devolve as linhas `FINAL:QUANTIDADE`. */
export type BreachedPasswordRangeLookup = (prefix: string, signal: AbortSignal) => Promise<string>;

const RANGE_URL = 'https://api.pwnedpasswords.com/range/';
const LOOKUP_TIMEOUT_MS = 2_000;

/** As mais usadas com 12 caracteres ou mais (as menores já caem no tamanho mínimo), em minúsculas. */
const LOCAL_BREACHED_PASSWORDS = new Set([
  '123456789012', '1234567890123', '12345678901234', '123456789012345', '1234567890123456', '012345678910', '123456123456',
  '123123123123', '111111111111', '000000000000', '112233445566', '121212121212', '987654321098', '123321123321',
  'password1234', 'password12345', 'password123456', 'passwordpassword', 'password2024', 'password2025', 'password2026', 'p@ssw0rd1234', 'p@ssword1234', 'p@ssw0rd2026', 'password@123',
  'qwertyuiop12', 'qwertyuiop123', 'qwerty123456', 'qwertyqwerty', 'qwertyuiopasdf', '1q2w3e4r5t6y', '1qaz2wsx3edc', 'zaq12wsxcde3', 'asdfghjkl123', 'abcd12345678', 'abc123456789', 'a1b2c3d4e5f6',
  'admin1234567', 'admin123456789', 'administrator', 'administrador', 'administrador123', 'admin@123456', 'welcome12345', 'welcome@1234', 'letmein12345', 'iloveyou1234', 'iloveyou12345', 'changeme1234', 'trustno1trustno1',
  'senha1234567', 'senha12345678', 'senha123456789', 'senhasenha123', 'senha@123456', 'senhasegura123', 'minhasenha123', 'mudar1234567', 'mudar@123456', 'trocar123456', 'brasil123456', 'brasil@12345', 'brasil@2026', 'flamengo1234', 'corinthians1', 'corinthians123', 'palmeiras123', 'saopaulo1234', 'jesus1234567', 'jesuscristo1', 'jesuscristo123', 'deusefiel123', 'familia12345', 'empresa12345', 'empresa@1234', 'teste1234567', 'teste@123456', 'amorzinho123',
]);

export class RangeBreachedPasswordChecker implements BreachedPasswordChecker {
  constructor(private readonly lookup?: BreachedPasswordRangeLookup, private readonly timeoutMs = LOOKUP_TIMEOUT_MS) {}

  async isBreached(password: string): Promise<boolean> {
    if (LOCAL_BREACHED_PASSWORDS.has(password.trim().toLowerCase())) return true;
    if (!this.lookup) return false;
    const hash = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
    const [prefix, suffix] = [hash.slice(0, 5), hash.slice(5)];
    try {
      const body = await this.lookup(prefix, AbortSignal.timeout(this.timeoutMs));
      return body.split('\n').some((line) => {
        const [candidate, count] = line.trim().split(':');
        // Quantidade zero é linha de enchimento do serviço (Add-Padding).
        return candidate?.toUpperCase() === suffix && Number(count) > 0;
      });
    } catch {
      return false;
    }
  }
}

export async function lookupBreachedPasswordRange(prefix: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${RANGE_URL}${prefix}`, { signal, headers: { 'Add-Padding': 'true' }, redirect: 'error' });
  if (!response.ok) throw new Error(`BREACHED_PASSWORD_LOOKUP_FAILED:${response.status}`);
  return response.text();
}

const checkers = new WeakMap<FastifyInstance, BreachedPasswordChecker>();

/** Em produção consulta o serviço; fora dela, só a lista local (nenhuma chamada externa em testes). */
export function breachedPasswordCheckerFor(app: FastifyInstance): BreachedPasswordChecker {
  const existing = checkers.get(app);
  if (existing) return existing;
  const created = new RangeBreachedPasswordChecker(app.config.get('NODE_ENV') === 'production' ? lookupBreachedPasswordRange : undefined);
  checkers.set(app, created);
  return created;
}

export function useBreachedPasswordChecker(app: FastifyInstance, checker: BreachedPasswordChecker): void {
  checkers.set(app, checker);
}

/** A regra de toda senha nova: a política de sempre e, passando nela, a consulta de vazamento. */
export async function checkNewPassword(
  checker: BreachedPasswordChecker,
  input: PasswordHashPolicyInput,
): Promise<PasswordHashPolicyDecision> {
  const decision = new DefaultPasswordHashPolicy().validate(input);
  if (!decision.allowed || !await checker.isBreached(input.password)) return decision;
  return {
    allowed: false,
    code: 'PASSWORD_BREACHED',
    message: 'Esta senha já apareceu em vazamentos conhecidos. Escolha outra.',
  };
}
