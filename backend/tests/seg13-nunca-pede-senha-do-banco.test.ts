import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * SEG-13: o DZ23 nunca pede senha do banco, senha do cartão nem código de segurança do cartão, em tela, aviso de erro, e-mail,
 * mensagem ou texto da assistente. A varredura lê todo o texto e todo nome de campo versionado que chega à pessoa.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const FOLDERS = ['src', 'public', 'backend/api/src', 'backend/shared'];
/** Listas do que é apagado do log, da trilha e do rascunho: citam o nome do campo para nunca guardá-lo. */
const MASKS = new Set(['src/features/drafts/draft-storage.ts', 'backend/api/src/audit-trail/redact.ts', 'backend/api/src/core/sensitive-text.ts']);

const ASKS = new RegExp([
  String.raw`(?:senha|pin)\s+(?:(?:num[ée]rica|de\s+(?:4|6|8|quatro|seis|oito)\s+d[íi]gitos)\s+)?(?:d[aeo]|usada\s+n[ao])\s+(?:seu\s+|sua\s+|teu\s+|tua\s+)?(?:banco|cart[ãa]o|conta\s+banc[áa]ria|internet\s+banking|(?:app|aplicativo)\s+do\s+banco)`,
  String.raw`senha\s+(?:banc[áa]ria|eletr[ôo]nica)`,
  String.raw`c[óo]digo\s+(?:de\s+seguran[çc]a(?!\s+do\s+contribuinte)|de\s+verifica[çc][ãa]o\s+do\s+cart[ãa]o|do\s+verso)`,
  String.raw`(?:tr[êe]s|3)\s+(?:n[úu]meros|d[íi]gitos)\s+(?:do\s+verso|atr[áa]s)`,
  String.raw`(?<![A-Za-z])(?:cvv2?|cvc2?|cvn)(?![a-z])`,
  String.raw`(?:card|cart[ãa]o)_?(?:cvv|cvc|pin|password|senha)|(?:bank|banco)_?(?:password|senha)|senha_?(?:banco|cart[ãa]o)|security_?code`,
].join('|'), 'iu');
/** Aviso de que não se deve informar é o contrário de pedir. */
const WARNS = /\b(?:nunca|n[ãa]o)\s+(?:pe[çd]|pedimos|pede|informe|digite|envie|passe|mande|compartilhe|solicit)/iu;

/** Só o que a pessoa ou o navegador recebe: comentário fica de fora. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, (text) => text.replace(/[^\n]/gu, ' ')).replace(/(^|[\s;,{(])\/\/[^\n]*/gu, '$1').replace(/^\s*--[^\n]*/gmu, '');
}
function asksIn(source: string): string[] {
  return withoutComments(source).split(/\n|(?<=[.!?])\s/u).filter((sentence) => ASKS.test(sentence) && !WARNS.test(sentence)).map((sentence) => sentence.trim().slice(0, 160));
}
function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = `${folder}/${name}`;
    if (statSync(path).isDirectory()) return name === 'node_modules' || name === 'dist' ? [] : files(path);
    return /\.(?:tsx?|jsx?|mjs|json|html|md|sql|txt)$/u.test(name) && !/\.(?:test|spec)\.tsx?$/u.test(name) ? [path] : [];
  });
}

describe('SEG-13: senha do banco, senha do cartão e código de segurança', () => {
  it('nenhuma tela, texto do servidor ou modelo de mensagem pede', () => {
    const all = FOLDERS.flatMap((folder) => files(`${root}${folder}`)).map((path) => path.slice(root.length));
    expect(all.length).toBeGreaterThan(1_000);
    const asks = all.filter((path) => !MASKS.has(path)).flatMap((path) => asksIn(readFileSync(`${root}${path}`, 'utf8')).map((text) => `${path}: ${text}`));
    expect(asks).toEqual([]);
  });

  it('a varredura reconhece o pedido em frase, campo e modelo, e não confunde com a senha do DZ23 nem com o aviso de segurança', () => {
    for (const text of [
      "message: 'O pagamento falhou. Informe a senha do seu banco para tentar de novo.'", '<label>Senha do cartão</label>', '<input name="cvv" />', '<Input id="cardCvv" />', "label: 'Código de segurança'",
      'Confirme a senha bancária', 'Digite a senha de 6 dígitos do cartão', 'Diga os 3 números do verso', 'Envie o PIN do cartão', "field: 'securityCode'", 'senha do aplicativo do banco', 'const x = { bank_password: 1 }',
    ]) expect(asksIn(text), text).toHaveLength(1);
    for (const text of [
      'Digite a senha da sua conta DZ23', "label: 'Senha do certificado'", 'Nunca pedimos a senha do banco.', 'Não informe o código de segurança do cartão a ninguém.', '// nunca pede CVV', '/* CVV\n não entra */',
      'Código de segurança do contribuinte, exigido pela SEFAZ', 'Código da verificação em duas etapas', 'Senha do aplicativo autenticador',
    ]) expect(asksIn(text), text).toEqual([]);
  });
});
