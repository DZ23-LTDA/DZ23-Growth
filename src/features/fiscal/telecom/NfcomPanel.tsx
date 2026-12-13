import { UtilityCycleIssue } from "../utility/UtilityCycleIssue";

/**
 * F4-M8b — NFCom (modelo 62) do ciclo do contrato. A aba "Comunicação (NFCom)" é do ramo de telecom (DEC-63); em "Mais tipos" qualquer
 * empresa com o modelo habilitado alcança a mesma tela. A prévia dos impostos (inclusive FUST e FUNTTEL "aguardando ato oficial") vem
 * do servidor; o cadastro do perfil dos serviços e dos assinantes mora nas Configurações fiscais.
 */
export function NfcomPanel() {
  return (
    <section aria-labelledby="nfcom-ciclos" className="space-y-3">
      <div className="space-y-1">
        <h2 id="nfcom-ciclos" className="text-lg font-semibold">Fatura de comunicação (NFCom)</h2>
        <p className="text-sm text-muted-foreground">A NFCom nasce do ciclo de cobrança de um contrato. Escolha o ciclo, confira a prévia do servidor e confirme.</p>
      </div>
      <p role="note" aria-label="Tabela de classificação da NFCom" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
        Hoje só os códigos da tabela oficial publicada (cClass, Informe Técnico NFCom 2025.001) são aceitos; código fora dela é recusado pelo servidor na prévia.
      </p>
      <UtilityCycleIssue model="nfcom" />
    </section>
  );
}
