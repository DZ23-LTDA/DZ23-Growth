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
  | 'recovery_codes_generated'
  | 'recovery_wait_started'
  | 'second_factor_recovered'
  | 'team_recovery_requested'
  | 'team_access_released'
  | 'recovery_cancelled'
  | 'team_recovery_cancelled'
  | 'recovery_contested'
  | 'team_recovery_contested'
  | 'integration_key_stops'
  | 'team_integration_key_stops';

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
  recovery_wait_started: 'Alguém, com a senha e o link do seu e-mail, pediu para recuperar a conta sem a chave de acesso nem o aplicativo. Em 72 horas a recuperação poderá ser concluída. Se não foi você, entre agora com a sua chave, o aplicativo ou um código de recuperação: isso cancela o pedido. Depois, troque a senha.',
  second_factor_recovered: 'A conta foi recuperada: a chave de acesso, o aplicativo e os códigos antigos deixaram de valer, e as sessões foram encerradas. Ao entrar, será preciso ativar a proteção de novo.',
  team_recovery_requested: 'Uma pessoa da sua equipe pediu para recuperar a conta porque perdeu a chave de acesso ou o aplicativo. Fale com ela por telefone ou pessoalmente e decida em Configurações, em Perfis de acesso.',
  team_access_released: 'A conta de uma pessoa da sua equipe foi recuperada sem a chave de acesso nem o aplicativo. Se você não esperava por isso, fale com ela e reveja os acessos da equipe.',
  recovery_cancelled: 'A recuperação da sua conta que estava em andamento foi cancelada. A proteção continua como estava. Se você não pediu nenhuma recuperação, troque a senha.',
  team_recovery_cancelled: 'O pedido de recuperação da conta de uma pessoa da sua equipe foi cancelado. Nada mudou no acesso dela. Se o pedido não era dela, peça que troque a senha.',
  recovery_contested: 'A recuperação da sua conta não conclui mais sozinha, porque a senha mudou ou alguém que entrou só com a senha pediu para parar. O pedido continua aberto: o dono da empresa ou a administração do DZ23 decide. Se foi você que pediu a recuperação, crie uma senha nova em Esqueci minha senha, o que tira quem entrou com a antiga, e fale com o dono da empresa ou com a administração do DZ23. Se não foi você, troque a senha.',
  team_recovery_contested: 'O pedido de recuperação da conta de uma pessoa da sua equipe não conclui mais sozinho e espera a sua decisão. Fale com ela por telefone ou pessoalmente e decida em Configurações, em Perfis de acesso.',
  integration_key_stops: 'A chave de integração que você criou vai parar de funcionar na data abaixo, e o que usa essa chave (loja virtual, site ou aplicativo) para junto. Para isso não acontecer, entre no DZ23 e ative a chave de acesso ou o aplicativo autenticador em Configurações, em Segurança.',
  team_integration_key_stops: 'Uma chave de integração da sua empresa vai parar de funcionar na data abaixo, porque a pessoa que a criou ainda não protegeu a conta. O que usa essa chave (loja virtual, site ou aplicativo) para junto. Peça que ela entre no DZ23 e ative a proteção, ou crie outra chave com uma conta protegida. A lista está na tela de integrações.',
};

/** undefined: evento de uma versão mais nova; o aviso sai com o texto geral. */
export function securityNoticeText(event: string | null | undefined): string | undefined {
  return event && Object.hasOwn(TEXT, event) ? TEXT[event as SecurityNoticeEvent] : undefined;
}
