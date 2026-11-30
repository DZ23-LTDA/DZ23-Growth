/**
 * Dúvidas frequentes da página inicial.
 *
 * Fonte única: a seção visível e os dados estruturados de FAQ leem daqui. Se
 * cada um tivesse a sua cópia, o texto publicado para o visitante e o texto
 * declarado ao buscador divergiriam na primeira edição — e o que vai para o
 * JSON-LD é lido por máquina como afirmação da empresa.
 */
export type PerguntaFrequente = {
  readonly pergunta: string;
  readonly resposta: string;
};

export const PERGUNTAS_FREQUENTES: readonly PerguntaFrequente[] = [
  {
    pergunta: "Preciso instalar algo?",
    resposta: "Não. A DZ23 roda direto no navegador.",
  },
  {
    pergunta: "Posso começar grátis?",
    resposta:
      "Sim. O teste tem 14 dias grátis sem cartão. Depois, vale o preço do plano e do ciclo escolhidos, "
      + "mostrado na tabela de preços; você pode cancelar antes da primeira cobrança.",
  },
  {
    pergunta: "Meus dados ficam seguros?",
    resposta: "Cada empresa tem dados isolados por tenant.",
  },
  {
    pergunta: "A Sofia executa ações sozinha?",
    resposta: "Ações sensíveis exigem aprovação e ficam registradas na auditoria.",
  },
];
