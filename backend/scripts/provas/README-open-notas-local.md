# Prova com o emissor local

`open-notas-local.mjs` roda o open_notas_br de verdade nesta máquina, numa cópia separada, e mede o que ele aceita e recusa em
31/12/2026, 01/01/2027, 04/01/2027 e 27/04/2027. Serve para decidir o que pode ser liberado e para perceber quando o emissor muda.

**O que ele não é:** autorização da SEFAZ. A resposta "aceito" quer dizer que a nota passou nas regras do emissor, foi assinada e
passou no esquema. Quem "autoriza" é o simulador do próprio emissor.

## Rodar

Precisa de Docker (imagens `postgres:16-alpine` e `redis:7-alpine`), Python 3.12, Git e internet só para instalar os pacotes do emissor.

```powershell
cd backend
node scripts/provas/open-notas-local.mjs `
  --emissor "<repositório do open_notas_br>" --commit origin/main `
  --pasta "<pasta nova, fora dos dois repositórios>" `
  --saida "<onde guardar pedidos, respostas e a tabela>" `
  --xsd-oficial "<pasta NFe do pacote de esquemas baixado do Portal da NF-e>"
```

Leva poucos minutos. `--manter` deixa a pasta no lugar, para a próxima rodada não reinstalar nada. Sem ele, tudo é apagado no fim.
`--nome <prefixo>` troca o começo do nome dos contêineres (padrão `r27-a4`), para duas rodadas não se confundirem na mesma máquina.
O emissor aceita 120 emissões por minuto; o script espera e repete quando ele responde 429, porque cota não é recusa da nota.

## Garantias

- O repositório do emissor é só lido (`git archive`). A cópia não tem `.git`.
- O emissor não sai da máquina: a trava é testada antes dos casos (conexão por IP, DNS, HTTP, UDP e outro programa). Se um deles passar, nada roda.
- O certificado é SINTETICO e nasce na hora. Nenhuma variável de ambiente do usuário chega ao emissor.
- Os contêineres, o servidor e a pasta são removidos no fim, mesmo com erro.

## O que sai

| Arquivo | Conteúdo |
|---|---|
| `CASOS.md` | tabela caso × resultado × o que a nota técnica manda |
| `resultado.json` | o mesmo, mais o commit, o hash do `openapi.json`, os pacotes e a prova da rede |
| `pedidos-e-respostas/` | cada pedido e cada resposta |
| `xml/` | o XML de cada nota aceita |

## O emissor mudou?

```powershell
$env:R27_EMISSOR_RESULTADO = "<saida>\resultado.json"
npx vitest run tests/r27-open-notas-local.contract.test.ts
```

O teste compara com a linha de base e mostra cada caso que mudou. Mudou para melhor: atualize a `LINHA_DE_BASE` no teste, com a evidência.
Mudou para pior: não libere.
