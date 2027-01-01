/*
 * Aviso por e-mail de mudança nos dados de acesso. O evento é gravado na fila junto com a mudança; o envio, com novas
 * tentativas, corre fora do pedido. O aparelho vem do navegador de quem fez a mudança (nunca de texto digitado).
 */
export type SecurityNoticeEvent =
  | 'password_created'
  | 'passkey_added'
  | 'passkey_removed'
  | 'passkey_reactivated'
  | 'passkeys_suspended'
  | 'google_linked'
  | 'second_factor_enabled'
  | 'second_factor_disabled'
  | 'recovery_codes_generated';

export type SecurityNotice = { event: SecurityNoticeEvent; device?: string };

const TEXT: Readonly<Record<SecurityNoticeEvent, string>> = {
  password_created: 'Uma senha foi criada para a sua conta.',
  passkey_added: 'Uma chave de acesso foi cadastrada na sua conta.',
  passkey_removed: 'Uma chave de acesso foi removida da sua conta.',
  passkey_reactivated: 'Uma chave de acesso foi reativada na sua conta.',
  passkeys_suspended: 'Sua senha foi redefinida e as chaves de acesso da conta ficaram suspensas até você reativar as que reconhece.',
  google_linked: 'A entrada com o Google foi ligada na sua conta.',
  second_factor_enabled: 'A verificação em duas etapas foi ligada na sua conta.',
  second_factor_disabled: 'A verificação em duas etapas foi desligada na sua conta.',
  recovery_codes_generated: 'Novos códigos de recuperação foram gerados para a sua conta.',
};

/** undefined: evento de uma versão mais nova; o aviso sai com o texto geral. */
export function securityNoticeText(event: string | null | undefined): string | undefined {
  return event && Object.hasOwn(TEXT, event) ? TEXT[event as SecurityNoticeEvent] : undefined;
}
