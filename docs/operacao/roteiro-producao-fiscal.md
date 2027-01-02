# Roteiro: abrir a emissão de notas em produção

A nota com data a partir de 01/01/2027 só sai em produção quando existe a prova de que a homologação oficial aprovou uma nota igual. O
repositório é público. Por isso a prova tem duas partes:

- **No repositório**, em `backend/data/liberacao-fiscal/reforma-2027.json`: o resumo (SHA-256) do retorno da autoridade, o ambiente, o estado,
  o mês e o dia do sim da dona. O modelo e o regime já estão na linha.
- **No servidor, numa pasta privada**: o arquivo que a autoridade devolveu. Ele tem a chave, o CNPJ e o protocolo. Nunca entra no
  repositório, em conversa, em e-mail nem em captura de tela.

Sem o arquivo, ou se ele não confere com o resumo, o sistema sobe normalmente, a produção fica **fechada** e o log diz o que falta. Simulação e
homologação continuam funcionando.

Os passos marcados `servidor` rodam no servidor ou no painel dele e não foram executados lá na escrita deste roteiro.

## Abrir uma combinação, na ordem

1. Emitir a nota na homologação oficial e guardar o XML com o protocolo de autorização (`protNFe` ou `nfeProc`; no CT-e, no MDF-e e nos outros,
   o equivalente; na NFS-e nacional, a nota inteira). A resposta do lote (`retEnviNFe`) não serve: ela traz também a situação do lote.
2. Conferir a chave no portal de homologação da autoridade. O sistema não consegue fazer isso sozinho. Conferir também que o emitente da nota é
   do regime da linha: o protocolo não diz o regime.
3. Calcular o resumo do arquivo, sem abrir nem salvar de novo depois (um espaço a mais muda o resumo):

```bash
sha256sum retorno.xml
```

No Windows: `(Get-FileHash retorno.xml -Algorithm SHA256).Hash.ToLower()`.

4. `servidor` Criar a pasta fora do código, por exemplo `/srv/dz23/retornos-homologacao`, e copiar o arquivo. Um arquivo `.xml` por nota, com
   qualquer nome. Só o usuário do contêiner lê (`node`, número 1000); ninguém mais:

```bash
install -d -m 0500 -o 1000 -g 1000 /srv/dz23/retornos-homologacao
install -m 0400 -o 1000 -g 1000 retorno.xml /srv/dz23/retornos-homologacao/
```

5. `servidor` Montar a pasta **só para leitura** e definir `FISCAL_RETORNOS_HOMOLOGACAO_DIR` com o caminho de dentro do contêiner, nos
   **três** programas que usam a trava: a API, a emissão automática (`worker:fiscal`) e as cobranças de contrato (`worker:contratos`).

```text
/srv/dz23/retornos-homologacao  ->  /run/dz23/retornos-homologacao (somente leitura)
FISCAL_RETORNOS_HOMOLOGACAO_DIR=/run/dz23/retornos-homologacao
```

6. Com o sim da dona, gravar a linha no repositório, num commit próprio:

```json
"producao": { "resumo": "<64 letras minúsculas e números>", "ambiente": "homologacao", "uf": "GO", "mes": "2027-01", "simDaDonaEm": "2027-01-20" }
```

   `liberadoEm` da linha não pode ser anterior à aprovação. A mesma nota não serve para dois regimes.

7. Publicar. A pasta é lida só na partida: arquivo novo pede reiniciar os três programas.

## Como confirmar

No log de cada um dos três programas, na partida:

| Evento | O que quer dizer |
| --- | --- |
| `fiscal.producao_conferida` | quantos retornos foram lidos, quantas linhas abriram e quantas ficaram fechadas |
| `fiscal.producao_fechada` | uma linha pede produção e continua fechada; a mensagem diz o que falta |

| A mensagem diz | O que fazer |
| --- | --- |
| a pasta dos retornos não está configurada | definir `FISCAL_RETORNOS_HOMOLOGACAO_DIR` (passo 5) |
| não foi possível ler a pasta dos retornos | conferir a montagem e a permissão (passos 4 e 5) |
| a pasta dos retornos não tem nenhum arquivo .xml | copiar o arquivo (passo 4) |
| a pasta dos retornos tem de ficar fora do repositório | mudar a pasta de lugar |
| nenhum retorno guardado confere com o resumo da linha | o arquivo foi alterado ou é outro: recalcular o resumo do original (passo 3) |
| outra (mês, estado, modelo, tpAmb, cStat, protocolo) | o arquivo é o do resumo, mas não é prova para esta linha: não contornar |

O log não mostra chave, CNPJ, protocolo, resumo nem nome de arquivo. Se aparecer algum, é defeito: avisar.

Depois, na tela de Configurações fiscais da empresa, a situação da liberação deixa de mostrar a produção como fechada.

## Voltar atrás

Tirar o campo `producao` da linha e publicar, ou esvaziar `FISCAL_RETORNOS_HOMOLOGACAO_DIR` e reiniciar os três programas: a produção fecha na
partida. As notas que já saíram continuam valendo.

## Cópia de segurança

Guardar uma cópia do arquivo no cofre da dona. Perdido o arquivo, a produção fecha na próxima partida e é preciso outra nota aprovada.
