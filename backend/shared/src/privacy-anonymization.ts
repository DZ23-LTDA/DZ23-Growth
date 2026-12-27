/**
 * F2-FIX11: o que a anonimização do titular (F2-H3) apaga — UMA lista para o servidor
 * (`party-anonymizer.ts`, gravada na resposta do pedido) e para a tela (`AnonymizeDialog`, antes de
 * confirmar). Mudou o que a anonimização faz? Mude aqui; os testes dos dois lados conferem.
 *
 * Fica de fora (guarda legal, LGPD art. 16, I): nome e documento ligados a vendas/pedidos, contas a
 * receber e contratos com cobrança gerada — só no registro de guarda, até o fim do prazo fiscal.
 * F2-FIX13: o texto guardado (contratos com cobrança, observações de vendas e pedidos) fica, sem nome,
 * documento, e-mail, telefone e endereço; o orçamento (não fiscal) perde as observações.
 * SEG-13: as conversas não entram aqui: dependem do que foi achado e decidido em cada pedido, e a frase delas nasce da conferência do fim
 * (`conversationsResponseText`, em erase-jobs.ts).
 * F2-FIX12: com contrato recorrente ativo ou suspenso a anonimização é recusada (encerre antes).
 */
export const ANONYMIZATION_ERASED_ITEMS: readonly string[] = Object.freeze([
  'endereços',
  'contatos',
  'e-mail',
  'telefones',
  'data de nascimento',
  'observações',
  'tags',
  'nome fantasia',
  'documento no cadastro',
  'inscrições estadual e municipal',
  'limite e situação de crédito',
  'consultas de crédito',
  'linhas brutas de planilha importada',
  'contato e observações das oportunidades (o título vira genérico)',
  'motivo de perda das oportunidades e do histórico de etapas, quando não é um motivo padrão',
  'nome, contato, seções e observações dos contratos sem cobrança',
  'nome, documento, e-mail, telefone e endereço no texto dos contratos com cobrança (nome e documento ficam só no registro de guarda)',
  'observação dos reajustes dos contratos',
  'observações dos orçamentos (o nome digitado no caixa vira genérico)',
  'links públicos dos orçamentos (revogados), com o nome, o comentário e o IP de quem decidiu pelo link e o e-mail para onde o link foi enviado',
  'nome, documento, e-mail, telefone e endereço nas observações das vendas e pedidos (o texto fica; nome e documento só no registro de guarda)',
  'cópia antiga do cadastro, das oportunidades, dos orçamentos e dos contratos (sistema anterior)',
  'nome no histórico de atividade dessas cópias antigas',
]);

/**
 * Motivos de perda que a tela oferece como atalho (`LoseDialog`). Não identificam ninguém: ficam na
 * anonimização. Qualquer outro texto pode citar a pessoa e vira `CRM_LOST_REASON_REMOVED`.
 */
export const CRM_STANDARD_LOST_REASONS = ['Preço', 'Prazo de entrega', 'Escolheu o concorrente', 'Sem resposta do cliente', 'Desistiu da compra'] as const;

/** Motivo de perda que entra no lugar do texto livre quando o titular é anonimizado. */
export const CRM_LOST_REASON_REMOVED = 'Motivo removido (LGPD)';
