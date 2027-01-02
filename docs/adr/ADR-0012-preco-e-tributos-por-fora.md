# ADR-0012 — Preço e tributos por fora: CBS e IBS na venda, na nota e na cobrança a partir de 2027

- **Status:** aceito em 02/01/2027, com a parte principal da R27 publicada (tag `reforma-2027`). Proposto em 22/12/2026 (R27-K1).
  A implementação é das tarefas A1 a A5, B1 a B8, C1 a C6 e D1 a D7 da linha R27.
- **Base:** cópia `dz23-ia-r27`, HEAD `ee2212503`.
- **Normas de referência:** GOAL V3.2 §10; Plano Mestre V3.1 §18.9 e §18.12; ADR-0001 (dinheiro), ADR-0002 (datas), ADR-0004 (motor),
  ADR-0007 (estoque e devolução); plano da R27 (`planos/R27-plano-rascunho.md`, seções 2 a 7).
- **Quem manda:** as decisões R-27-01 a R-27-14 do LEDGER valem acima do plano. Onde esta ADR e o plano divergem, vale esta ADR.
- **Requisitos:** REQ-R27-001, 002 e 003.
- **Fontes:** endereço, versão, data e SHA-256 em `evidencias/R27/K1/README.md`; respostas e trechos em `evidencias/R27/K1/PERGUNTAS.md`.

## 1. Contexto

> **Atualização de 01/01/2027.** A cobrança da CBS, do IBS e do Imposto Seletivo começa em **01/03/2027** (decisão do STF nas ADIs 8.053 e 8.071 e
> comunicado conjunto do CGIBS e da Receita Federal de 23/12/2026). Em janeiro e fevereiro a nota leva CBS e IBS só no destaque, nada entra no preço, na
> venda nem no que se paga, e PIS e COFINS seguem devidos. Onde este ADR diz "desde 01/01/2027" ou "em 2027" sobre a cobrança, vale a data do catálogo
> (`backend/data/regras-fiscais/reforma.json`, lida por `tax-rules/reform-calendar.ts`). Mudar a data é mudar o catálogo.

Desde 01/01/2027 a CBS (10,4 %) e o IBS (0,05 % + 0,05 %) são cobrados **por fora**: somam ao preço e não entram na própria base (LC 214/2025, arts. 12,
§ 2º, 344 e 347; Resolução do Senado 61/2026, art. 1º). PIS e COFINS acabam na mesma data (art. 542). Na nota, `vProd` e `vNF` ficam sem CBS e IBS;
`vItem` e `vNFTot` os incluem (NT 2026.008 v1.02, item 1).

Hoje o DZ23 cobra o valor da venda e calcula o imposto à parte. Em 2027 isso daria nota com um total e cobrança com outro. Carregar só a alíquota
esconderia o erro em vez de resolvê-lo.

## 2. Decisões

### 2.1 Tudo junto, por etapas, atrás de uma trava (R-27-01, R-27-02, R-27-03, R-27-05)

- **Decisão.** Alíquota da CBS, fim do PIS/COFINS, total da nota, valor cobrado, conferência e devolução são liberados **juntos**, por contribuinte e modelo.
  A liberação mora só em `backend/data/liberacao-fiscal/reforma-2027.json`; combinação ausente é fechada. Abrir é um commit do coordenador, com a evidência
  na linha. Não há variável de ambiente, tela nem permissão que abra.
- **Etapas.** E0: tudo travado, com aviso. E1: Simples na guia única e MEI, NF-e e NFC-e. E2: Lucro Real e Presumido com preço "inclui". E3: NFS-e.
  E4: preço "sem imposto". E5: Simples por fora e acima do sublimite. A linha é própria; a onda 1 começou antes da JUNCAO-W6.
- **Rejeitado.** Soltar a alíquota sozinha: a nota sairia com total diferente da cobrança.
- **Se estiver errado.** A empresa emite por outro sistema por mais tempo. Nunca sai nota errada.

### 2.2 Um cálculo só

- **Decisão.** O imposto sai de `calculateTaxes`. O preço com ou sem imposto sai de `fiscal/price-composition/`. Venda, contrato, caixa, OS, título, boleto,
  PIX, nota e relatório **leem** o resultado gravado. `sem_efeito` devolve o caminho de hoje, sem linha nova e sem mudar centavo.
- **Quem decide** é a regra vigente na data do fato, nunca um `if` de ano (ADR-0004, §2.8).
- **Se a regra mudar** entre a venda e a nota, a emissão para com `409 PRICE_COMPOSITION_STALE`. O valor já cobrado não muda sozinho.

### 2.3 Dois modos de preço (R-27-04, R-27-09)

- **"sem":** o combinado é o valor sem imposto; o cliente paga combinado + CBS + IBS.
- **"inclui":** o combinado é o que o cliente paga. Procura-se o valor sem imposto cuja conta completa, inclusive ICMS, deixa a **menor sobra** sem passar
  do combinado. No empate, fica o **maior** valor sem imposto.
- **O total nem sempre cresce com o valor sem imposto (R-27-09, corrige o plano).** Isso só é garantido com um imposto fora da base. Com ICMS + DIFAL + FCP,
  o total pode repetir ou cair: de 167,74 para 167,75 sem imposto, ele vai de 181,40 para **181,39**. Por isso a busca confere os vizinhos do ponto de virada.
- **Por linha, nunca pelo total.** `preço ÷ 1,105` está errado: o ICMS, o ISS e a redução mudam o divisor.
- **Ordem da escolha:** contrato, tabela de preço, empresa. No caixa é sempre "inclui". O modo fica gravado na venda ao confirmar.

### 2.4 O centavo que não fecha (R-27-04, R-27-09)

- **Decisão.** Em NF-e e NFC-e o cliente paga exatamente o combinado. O centavo que falta (1 a 3) vai para os tributos da linha, no máximo 1 em cada, começando
  pelo que **mais perdeu no arredondamento** (valor exato menos valor arredondado); empate: CBS, IBS do estado, IBS do município.
- **Não é o "maior resto da divisão" ao pé da letra (corrige o plano).** Na V03, a CBS exata é 392,496 centavos e foi arredondada para 392: perdeu 0,496. O IBS exato é
  1,887 e já foi arredondado para 2: não perdeu nada. O centavo é da CBS, embora o resto do IBS (0,887) seja maior.
- **Por que a nota aceita.** A NT 2025.002 v1.61 tolera 0,01 a mais ou a menos em cada um: regras **UB35-10** (IBS do estado, rejeição 1041), **UB54-10** (IBS do município,
  1052) e **UB67-10** (CBS, 1069), conferidas na imagem.
- **Exceção da NFS-e.** O sistema nacional calcula a CBS e o IBS; não há como enviar o centavo. O cliente paga até 3 centavos **a menos** por item.
- **Rejeitado.** Cobrar 1 centavo a menos na NF-e (diverge da etiqueta e do PIX), 1 a mais (acima do anunciado) ou usar desconto (não fecha).

Valores exatos (ICMS 18 %, ISS 5 %, DIFAL 13,5 % e FCP 2 % SINTÉTICOS). A tabela completa, V01 a V40, está em
`backend/tests/fixtures/reforma-2027/valores.SINTETICO.json`; `r27-valores-exatos.test.ts` confere cada linha e também este quadro.

| Id | Caso | Combinado | Sem imposto | Cliente paga |
|---|---|---:|---:|---:|
| V01 | produto, preço "sem" | 1.000,00 | 1.000,00 | 1.086,10 |
| V02 | produto, "inclui" | 1.000,00 | 920,72 | 1.000,00 |
| V03 | falta 1 centavo, vai para a CBS | 50,00 | 46,03 | 50,00 |
| V09 | NFS-e: sobra 1 centavo para o cliente | 90,00 | 81,83 | 89,99 |
| V37 | ICMS + DIFAL + FCP: o vizinho fecha exato | 181,40 | 167,74 | 181,40 |
| V38 | os três, faltam 2 centavos | 69,78 | 64,52 | 69,78 |
| V40 | o mesmo, sem ajuste permitido | 69,78 | 64,52 | 69,76 |

### 2.5 Frete e desconto vão para a nota por linha (R-27-10)

- **Decisão.** A nota recebe frete, seguro, outras despesas e desconto **já rateados por linha**, vindos da composição. Mandar só os totais faz o motor refazer o rateio.
- **Motivo.** Com os totais, alguma linha muda 1 centavo em metade das vendas sorteadas pela A2 (150 de 300), e a CBS deixa de bater.
- **Conta.** `desconto líquido = NBR 5891(desconto × S ÷ combinado)`; depois `S + desconto líquido` é repartido entre produto, frete e outras pelo maior resto. Assim
  `vProd − vDesc + vFrete + vOutro = S`. `vUnCom` leva até 10 casas.

### 2.6 IPI e ICMS-ST (R-27-06, R-27-11)

- **Decisão.** Somam **sempre por cima** do preço combinado. Não existe "preço já inclui IPI e ST" nesta linha: em alguns preços a conta não fecha, e a tolerância de
  1 centavo é só da CBS e do IBS.
- A tarefa D7 passa a cobrar o total da nota também em 2026, com prova do defeito antes, aviso à pessoa e nenhuma mudança em venda já confirmada.

### 2.7 Devolução, cancelamento, parcelas e baixas

- **Devolução e cancelamento** usam base e alíquota da operação original (LC 214, arts. 12, § 7º, e 17). Parcial é pelo **acumulado**:
  `NBR 5891(valor × devolvido ÷ vendido)` menos o que já voltou.
- **Devolução em 2027 de venda de 2026.** Nada de CBS ou IBS por fora. A regra UB12-10 dispensa o grupo `IBSCBS` quando a nota original é anterior a 2027, e as regras
  Q01-20 e S01-20 dispensam os grupos PIS e COFINS em nota emitida desde 2027. O vendedor ganha **crédito de CBS** igual ao PIS/COFINS da venda (LC 214, art. 379;
  Decreto 12.955/2026, art. 603), só para compensar CBS. O DZ23 informa o valor; quem lança é o contador.
- **Parcelas:** divisão atual sobre o que o cliente paga. **Título:** receita e "CBS e IBS cobrados" com os pesos gravados. CBS e IBS ficam fora do resultado, em grupo próprio da DRE.
- **Compras (R-27-08):** CT-e e NFS-e recebidos em 2027 viram conta a pagar pelo total com CBS e IBS; a devolução ao fornecedor também os leva.

### 2.8 Data do fato e data digitada para trás (R-27-12, R-27-13)

- **Decisão.** A data do fato vem do **instante** da operação no fuso do **estabelecimento emissor**, não do dia da empresa.
- Data digitada que cruza a virada do ano pede motivo e fica na trilha. O limite de atraso é o do autorizador:

| Modelo | Atraso máximo na emissão normal | Regra | Rejeição |
|---|---|---|---|
| NF-e | 30 dias, ou outro limite da SEFAZ do estado; acima de 7 dias autoriza "fora de prazo" (cStat 150) | B09-20 | 228 |
| NFC-e | 5 minutos | B09-40 | 704 |
| CT-e | 168 horas | H077 | 228 |
| MDF-e | 24 horas | F80 | 228 |
| DC-e | 5 minutos | B07-20 | 704 |
| NFS-e nacional | sem limite em dias; a competência não pode ser futura nem anterior ao convênio do município | E0015 e E0016 | E0015 e E0016 |

- O número do DZ23 é o **teto nacional**. O estado pode reduzir o da NF-e; essa recusa volta da SEFAZ e é mostrada à pessoa.
- **MDF-e, NFC-e e DC-e:** passada a virada, um documento de 2026 com data digitada só é aceito nesse prazo curto. O CT-e só até 7 dias.

### 2.9 Simples e MEI (R-27-07)

- **Quadro da NT 2026.005 v1.01, item 2.3, lido na imagem:**

| Emitente | `tpRegimeIBSCBS` | `cAtivSN` | `gIBSCBS` | `gTribSN` |
|---|---|---|---|---|
| CRT 1, guia única | não informar | informar | não informar | `gIBSSN` e `gCBSSN` |
| CRT 2, guia única | não informar | informar | IBS do estado e do município, e CBS com alíquota **zerada** | só `gCBSSN` |
| CRT 1 ou 2, por fora | 1 | informar | IBS do estado e do município, e CBS | não informar |
| MEI (CRT 4) | — | — | não informa o grupo `IBSCBS` inteiro | — |

- **Corrige o plano.** Esses campos estão em produção desde **14/12/2026**. "Implementação futura" é só do **evento** 412140, gerado pelo fisco.
- PIS e COFINS com CST 49 e valor zero no Simples e no MEI até o emissor aceitar a ausência (R-27-07). A nota técnica dispensa os grupos; não achei regra que os proíba.
- O DZ23 envia `cAtivSN` em todo item da nota do Simples (CRT 1 e 2), sem perguntar ao emissor; MEI e regime normal não o levam. Por isso o emissor que
  conhece o campo é atualizado **antes** do DZ23: o antigo recusa a nota. `gTribSN` ainda não vai: falta o cálculo oficial da alíquota efetiva (L-02).

### 2.10 Casos com aviso, sem inventar regra (R-27-14)

- **Contrato que atravessa a virada** fica travado para nota até a C3 tratá-lo, **antes** de qualquer liberação que alcance contrato. O aviso chega à prévia pela B4, inclusive em MDF-e e DC-e.
- **Sinal antes da entrega:** a nota final sai pelo total. A antecipação exige documento em até 5 dias do pagamento; é dispensada se a entrega também ocorrer em até 5 dias
  (Decreto 12.955, art. 10, §§ 5º-B e 5º-C). O emissor ainda não monta esse documento: o DZ23 avisa e abre pendência.
- **Juros e multa** entram na base (LC 214, art. 12, § 1º, II): listados para o contador. **Imposto Seletivo** e `indTransicao408`: recusados ou só com decisão do contador.
- **MDF-e e DC-e** não têm campo de CBS ou IBS. Continuam travados até a B8.

### 2.11 Versão do motor

`fiscal-engine:v2` só é gravada quando o cálculo usa regra com efeito novo ou soma tributo por fora. Sem isso continua `v1`, com os mesmos campos e o mesmo hash.

## 3. Alternativas rejeitadas

| Alternativa | Por que não |
|---|---|
| Dividir o preço por um fator fixo | Erra com ICMS, ISS ou redução |
| Calcular pelo total da venda | A nota é conferida item a item |
| Só busca binária | Erra quando o total cai (V37) |
| Imposto por fora como item da venda | Conta duas vezes na receita, na comissão e no estoque |
| Recalcular a venda na emissão | O cliente já pagou; o valor não pode mudar |

## 4. Consequências

- A receita da empresa passa a ser o valor sem CBS e IBS. Margem e faturamento usam esse valor; o combinado continua sendo a base padrão da comissão.
- Se a SEFAZ retirar a tolerância de 1 centavo, só o ajuste da linha muda: passa para o modo que desconta.

## 5. Lacunas abertas

| # | Severidade | Lacuna | Quem decide |
|---|---|---|---|
| L-01 | **CRÍTICO** | **CBS e IBS na base do ICMS.** São Paulo (RC 40123/2026) e Paraná (Boletim 028/2026) dizem que **entram** a partir de 2027. Toda a tabela supõe que não. Em 1.000,00 com ICMS de 18 %, preço "inclui", o ICMS seria 180,00 em vez de 165,73. Não achei convênio do Confaz | Coordenador e contador, antes de abrir a E2 ou a E4. Sugestão: regra por estado, como dado |
| L-02 | **ALTO** | O CRT 1 deve informar `cAtivSN` e `gTribSN`, com a alíquota efetiva do Simples. O plano da E1 não previa. Não achei regra que rejeite a falta | Coordenador, antes de abrir a E1; A4 prova no emissor |
| L-03 | **ALTO** | Em contrato de execução continuada, o fato gerador é a emissão da fatura ou o pagamento, o que vier primeiro (LC 214, art. 10, § 3º; Decreto 12.955, art. 10, § 4º). O DZ23 usa o dia 1º da competência. Uma fatura de dezembro da competência de janeiro pode ser fato de **2026** | Contador; C3 |
| L-04 | ALTO | NFS-e do Simples: o leiaute de produção de 10/12/2026 ainda não tem os campos do Simples; a Receita anuncia para janeiro | E3 travada; B3 |
| L-05 | MÉDIO | Arredondamento da calculadora do sistema nacional da NFS-e: sem descrição oficial | B3 prova em produção restrita |
| L-06 | MÉDIO | Nenhuma norma de consumo cita CBS e IBS no preço anunciado. A NT 2026.010 (itens 4.8 a 4.11) trata do DANFE: preço de gôndola já com CBS e IBS | Mantido "inclui" como padrão |
| L-07 | MÉDIO | Como mostrar na nota de devolução o PIS/COFINS da venda de 2026 | Contador; B5 |

## 6. Testes que provam esta ADR

`r27-valores-exatos` (K1); `r27-trava-liberacao` e `r27-trava-emissao` (A1); `r27-conta-do-preco` e `r27-conta-do-preco-propriedades` (A2);
`r27-preco-e-tributos*` (A3); e, a criar, `r27-motor-2026-igual` e `r27-motor-2027` (B1) e `r27-uma-conta-so`.
