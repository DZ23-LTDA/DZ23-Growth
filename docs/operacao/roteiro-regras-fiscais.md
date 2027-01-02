# Roteiro: regras fiscais (ida e volta)

O valor de CBS, IBS, PIS, COFINS e dos outros impostos vem do catálogo de regras no banco. O programa e o catálogo andam juntos:
a imagem da API leva os arquivos de regras e os documentos oficiais que os provam, e carrega o catálogo **antes** de subir o
programa. Se a carga falha, nada muda no banco, o programa novo não sobe e o anterior continua no ar.

Os blocos marcados `servidor` rodam no servidor ou no painel e não foram executados lá na escrita deste roteiro. A ordem de ida
e a de volta foram provadas em banco descartável.

**Aviso para a volta:** o programa anterior a esta mudança calcula CBS e IBS para o cliente pagar desde 01/01/2027: 1.086,10 numa venda
de 1.000,00 com preço "sem imposto". Duas travas do banco impedem que isso seja cobrado antes de 01/03/2027:

- **A imagem anterior não sobe.** Ela encontra no banco migrações que não conhece, escreve `MIGRATION_LEDGER_ORPHANS` no log e para. A
  versão que estava no ar continua.
- **Se alguém a fizer subir mesmo assim, o banco recusa** a venda, o orçamento confirmado, a cobrança do contrato ou a ordem de serviço com
  CBS ou IBS cobrado em data anterior a 01/03/2027.

Por isso, antes de 01/03/2027, o caminho é corrigir e publicar uma versão nova. Voltar é a última saída, com o sim da dona, com a venda
das empresas do regime normal parada: para elas, o programa anterior não vende até 28/02/2027.

## Como a pessoa percebe

- Depois de publicar, a API não sobe e a versão anterior continua.
- Venda ou orçamento com preço "sem imposto" é recusado com "As regras de imposto do DZ23 ainda não foram atualizadas para esta data".
- A cobrança do contrato não sai, com a tarefa "Cobrança não gerada" e o mesmo motivo. Ela sai sozinha depois da carga, com
  vencimento novo; ninguém precisa cobrar por fora.
- Com o programa anterior no ar antes de 01/03/2027, a empresa do regime normal tenta vender e a tela mostra só um erro geral do servidor.
  O programa anterior não sabe explicar a recusa. **Nada fica gravado pela metade** e nada é cobrado. Na tela de Vendas, o que foi digitado
  continua no formulário. No caixa, a venda e o recebimento ficam gravados pelo valor do caixa; só a cópia dela em Vendas espera e entra
  sozinha quando o programa atual voltar. Nessas vendas do caixa, o Financeiro separa como CBS e IBS uma parte do que era receita: o
  cliente pagou o preço certo, mas a separação precisa ser conferida com o contador. Empresa do Simples e MEI vendem normalmente.
- No log do banco, a recusa diz "A CBS e o IBS só são cobrados do cliente em operação a partir de 01/03/2027".

## O que olhar

1. O fim do log da publicação. Na falha, a última linha é um JSON com `"ok":false`, o `code` e
   "As regras fiscais NÃO foram carregadas e nada mudou no banco".

| `code` | O que é | O que fazer |
| --- | --- | --- |
| `TAX_RULE_DATABASE_URL_MISSING` | falta `DATABASE_MIGRATION_URL` no ambiente da API | completar a variável e publicar de novo |
| `TAX_RULE_IMPORT_ROLE` | a conexão não é a do papel `dz23_migrator` | corrigir a variável |
| `TAX_RULE_SOURCE_HASH_MISMATCH` | documento oficial faltando ou diferente do conferido | não contornar: publicar a imagem certa |
| `TAX_RULE_CATALOG_INVALID` | arquivo de regras com erro | corrigir no repositório e publicar de novo |
| `TAX_RULE_LOAD_BUSY` | outra carga está em andamento há mais de 2 minutos | ver se um contêiner antigo ficou preso na carga; encerrado ele, publicar de novo |
| `MIGRATION_LEDGER_ORPHANS` | a imagem publicada é anterior ao banco | publicar de novo a versão nova; para voltar de verdade, a seção "Volta" |
| `TAX_RULE_IMPORT_FAILED` | banco fora do ar ou recusa do banco | ver o log do banco; se foi durante uma volta, a ordem dela, abaixo |

2. O comando de partida no painel tem de estar **vazio** (vale o da imagem). Preenchido, ele pula a migração e a carga.
3. Desde quando o catálogo cobra a CBS. Entre no banco como `dz23_migrator`, só para ler:

```sql
SELECT rule_id, rate_ppm, valid_from, valid_to, recorded_at FROM public.fiscal_tax_rules
 WHERE superseded_at IS NULL AND rule_id LIKE 'nacional.cbs.%' ORDER BY valid_from;
```

A regra `nacional.cbs.referencia-2027` tem de começar em 01/03/2027.

## O que fazer, na ordem

### Ida (publicar)

1. Conferir os arquivos no repositório, sem banco:

```bash
npm --prefix backend run build
npm --prefix backend run fiscal:regras:importar -- --so-conferir
```

2. Publicar a API e esperar o log mostrar `"ok": true` da carga e a API responder.
3. Só então publicar os programas de fundo e o site. Programa de fundo novo com catálogo antigo não cobra errado: ele espera e avisa.

### A carga falhou na publicação

1. Não trocar o comando de partida para "passar por cima".
2. Resolver pela tabela acima e publicar de novo. Repetir a carga é seguro: o que já está certo não é gravado de novo, e duas cargas
   juntas esperam uma pela outra.
3. Para repetir só a carga, no contêiner da API **nova**, com `DATABASE_MIGRATION_URL`:

```bash servidor
node dist/scripts/importar-regras-fiscais.js
```

### Volta (programa anterior)

Ler o aviso do começo. A ordem é: fechar a venda, **catálogo anterior primeiro, pelo programa novo**, e só depois o programa anterior.
O programa anterior não sabe desligar as regras que não conhece. A trava do banco sobre a data da cobrança **fica**: nenhum passo a tira.

1. Parar os programas de fundo que cobram (Contratos e Financeiro).
2. Tirar do repositório os arquivos de regras da versão para onde se volta:

```bash
git show <commit-anterior>:backend/data/regras-fiscais/nacionais.json > nacionais-anterior.json
git show <commit-anterior>:backend/data/regras-fiscais/reforma.json > reforma-anterior.json
```

3. Copiar os dois para `/tmp` do contêiner da API **nova** e carregar por ela:

```bash servidor
node dist/scripts/importar-regras-fiscais.js --arquivo /tmp/nacionais-anterior.json --arquivo /tmp/reforma-anterior.json
```

4. Com `"ok": true`, publicar a API do commit anterior com o comando de partida sem a migração, só para esta volta, e, depois, os programas
   de fundo do mesmo commit. Se o programa novo reiniciar entre o passo 3 e este, ele recoloca as regras novas: repetir o passo 3.

```bash servidor
sh -c "unset DATABASE_MIGRATION_URL && exec node dist/api/src/main.js"
```

5. Se a ordem foi trocada e a carga anterior falhou: nada foi gravado. Abrir um contêiner avulso da imagem nova e fazer o passo 3.
6. Para ir de novo, **esvaziar o comando de partida** e publicar a versão nova: a carga dela refaz o catálogo sozinha.

## Como confirmar que voltou

- O log da API mostra `"ok": true` da carga e a API responde.
- A consulta acima mostra a data certa.
- Um orçamento de teste de 1.000,00 com preço "sem imposto" dá **1.000,00** com data até 28/02/2027. Se der 1.086,10, o programa no ar é o
  anterior: o banco recusa a venda, mas o orçamento sai com o valor errado. Parar e chamar a dona.
- As tarefas "Cobrança não gerada" desse motivo fecham sozinhas na rodada seguinte dos contratos.

## Quando chamar ajuda

- A dona, antes de qualquer volta atrás e sempre que alguma venda tiver saído com imposto a mais: é devolução de dinheiro.
- O contador, quando a dúvida for a alíquota ou a data, não a carga.
