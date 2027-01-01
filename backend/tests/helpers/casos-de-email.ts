/** A tabela única do e-mail: a leitura do servidor (shared/src/email-addresses) e a do banco (dz23_private.email_keys) dão o mesmo para todos. */
export const EMAIL_CASES: ReadonlyArray<readonly [text: string, keys: readonly string[]]> = [
  ['ana@x.com', ['ana@x.com']],
  ['  Ana@X.com ', ['ana@x.com']],
  ['ana+loja@x.com', ['ana@x.com']],
  ['ana+loja+2@x.com', ['ana@x.com']],
  ['ana@x.com; bia@y.com.br', ['ana@x.com', 'bia@y.com.br']],
  ['bia@y.com.br / ana@x.com', ['ana@x.com', 'bia@y.com.br']],
  ['ana@x.com,ANA+nota@x.com', ['ana@x.com']],
  ['Ana Souza <ana.souza@x.com>', ['ana.souza@x.com']],
  ['mailto:ana@x.com.', ['ana@x.com']],
  ['ana@x.com\u00a0bia@x.com', ['ana@x.com', 'bia@x.com']],
  ['ana_1-b@sub.x.com (trabalho)', ['ana_1-b@sub.x.com']],
  ['+5511987654321@s.whatsapp.net', ['+5511987654321@s.whatsapp.net']],
  ['@loja', []],
  ['ana@', []],
  ['não tem', []],
  ['', []],
];
