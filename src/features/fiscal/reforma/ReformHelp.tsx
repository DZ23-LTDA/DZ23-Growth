const NOTICE_URL = "https://www.cgibs.gov.br/comite-gestor-do-ibs-e-receita-federal-emitem-comunicado-conjunto-sobre-adiamento-da-reforma-tributaria";

const TOPICS: ReadonlyArray<readonly [string, string]> = [
  ["O que são CBS e IBS", "São os impostos novos sobre a venda. CBS é a Contribuição sobre Bens e Serviços, federal. IBS é o Imposto sobre Bens e Serviços, dos estados e municípios."],
  ["Quando começa", "A cobrança começa em 1º de março de 2027. Até 28 de fevereiro de 2027 é teste: a nota mostra CBS e IBS só como informação e o cliente não paga nada a mais, e o PIS (Programa de Integração Social) e a Cofins (Contribuição para o Financiamento da Seguridade Social) continuam. Quem está no Simples Nacional, sem ter optado por pagar CBS e IBS à parte, não precisa mostrá-los nesse período."],
  ["Simples Nacional e MEI", "Quem paga tudo na guia única do Simples Nacional, ou é MEI (Microempreendedor Individual), não soma CBS e IBS: o cliente paga o preço cadastrado."],
  ["O preço que você cadastra", "Para as outras empresas, o normal é o preço já ter CBS e IBS dentro: o cliente paga o preço anunciado. Somar os dois na cobrança é uma escolha de Configurações › Vendas › Preço e impostos, e só aparece liberada quando o DZ23 pode fazer isso para a sua empresa. No caixa vale sempre o preço final. Trocar a escolha não muda vendas nem notas já feitas."],
  ["Cliente paga", "Na venda, no contrato e ao cobrar a ordem de serviço, é o valor a cobrar. Quando a tela disser “sem os impostos por fora”, o total ainda vai crescer, e o DZ23 mostra o valor certo antes de confirmar. IPI (Imposto sobre Produtos Industrializados) e ICMS-ST (imposto estadual recolhido antes, por substituição tributária) somam por cima do preço."],
  ["Diferença de centavos", "Às vezes a conta não fecha em centavos. Em nota de produto, o cliente paga exatamente o preço. Em nota de serviço, pode pagar até 3 centavos a menos por item, e a tela mostra como ajuste de centavo."],
  ["Se a nota não puder sair", "Quando o DZ23 ainda não pode emitir a nota de um caso de 2027, ele recusa e mostra o motivo e o que fazer."],
  ["Na dúvida", "Regras de imposto mudam e cada empresa tem o seu caso: confirme com o seu contador."],
];

/** REQ-R27-047: ajuda em linguagem simples sobre CBS e IBS, junto das telas em que eles aparecem. Só texto: nenhuma conta aqui. */
export function ReformHelp() {
  return (
    <details className="rounded-lg border border-border px-3">
      <summary className="flex min-h-[44px] cursor-pointer items-center rounded-md text-sm font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        Ajuda: o que muda com CBS e IBS em 2027
      </summary>
      <div className="max-w-2xl space-y-3 pb-3 text-sm">
        <dl className="space-y-3">
          {TOPICS.map(([title, text]) => (
            <div key={title}>
              <dt className="font-semibold text-foreground">{title}</dt>
              <dd className="text-muted-foreground">{text}</dd>
            </div>
          ))}
        </dl>
        <a href={NOTICE_URL} target="_blank" rel="noreferrer" className="inline-flex min-h-[44px] items-center text-foreground underline">
          Comunicado oficial de 23/12/2026 sobre a data (abre em outra aba)
        </a>
      </div>
    </details>
  );
}
