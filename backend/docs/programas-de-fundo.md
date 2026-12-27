# Programas de fundo: como publicar, conferir e parar

Além da API, o DZ23 tem oito programas que trabalham sozinhos. Todos usam a mesma imagem da API e estão no
`docker-compose.production.example.yml`.

| Programa (serviço) | O que faz | O que a pessoa nota se ele parar |
|---|---|---|
| `dz23-worker-email` | Envia o e-mail de redefinição de senha | O e-mail de "esqueci minha senha" não chega |
| `dz23-worker-omnichannel` | Envia e recebe as mensagens da fila de atendimento | Mensagens ficam "na fila" e o cliente não recebe |
| `dz23-worker-contratos` | Gera as cobranças dos contratos recorrentes | A mensalidade do contrato não aparece no financeiro |
| `dz23-worker-financeiro` | Recorrências, banco, Pix, boletos, régua de cobrança, limpeza LGPD | Extrato não atualiza, lembrete de cobrança não sai |
| `dz23-worker-fiscal` | Confere notas, emite as automáticas, captura notas recebidas, envia ao cliente, prepara o emissor de cada empresa | Nota fica "processando", a emissão automática para e empresa nova fica em "Preparando o emissor" |
| `dz23-worker-operacoes` | Alertas de validade, conferência de estoque, reservas, limpezas | Sem alerta de validade; reserva vencida segue segurando estoque |
| `dz23-worker-relatorios` | Gera exportações e envia os relatórios agendados | Exportação fica "em preparo"; relatório agendado não chega |
| `dz23-worker-integracoes` | Webhooks de saída e pedidos das lojas virtuais | Pedido da loja não entra; sistema do cliente não recebe o aviso |

## Ordem na publicação

1. **Parar o que está no ar**, programas primeiro e API depois (o de atendimento fala com a API):
   `docker compose -f docker-compose.production.example.yml --env-file <arquivo> stop dz23-worker-email dz23-worker-omnichannel dz23-worker-contratos dz23-worker-financeiro dz23-worker-fiscal dz23-worker-operacoes dz23-worker-relatorios dz23-worker-integracoes`
   e depois `... stop dz23-api`.
2. **Construir a imagem**: `... build dz23-api`
3. **Migrar e subir a API** (a própria subida dela aplica as migrações): `... up -d dz23-api`, e esperar ficar `healthy`.
4. **Subir os programas**: `... up -d`

`<arquivo>` é o seu arquivo de variáveis (modelo: `.env.production.example`). Ele fica fora do repositório.

Antes da primeira vez, o banco precisa ter os papéis da API, do agendador (`dz23_scheduler`) e da fila de
atendimento (`dz23_omnichannel_worker`) com senha.

## Como saber se cada um está vivo

`docker compose -f docker-compose.production.example.yml --env-file <arquivo> ps`

- `healthy`: está rodando **e** terminando as rodadas.
- `starting`: acabou de subir (até 2 minutos).
- `unhealthy`: o processo pode até estar de pé, mas a rotina parou ou está falhando. Veja o motivo com
  `docker inspect --format "{{json .State.Health.Log}}" <contêiner>` e os registros com `... logs --tail 100 <serviço>`.

O motivo aparece assim: `SEM_RODADA` (ainda não terminou nenhuma), `RODADA_PARADA` (passou do tempo sem terminar uma:
15 minutos, 3 horas nos contratos, 5 minutos nos webhooks) ou `ROTINA_FALHANDO` (uma rotina falhou em todas as empresas
três vezes seguidas). O fiscal tem dois laços, `fiscal` e `emissor`; o segundo prepara o emissor de cada empresa e só
fica `unhealthy` se parar de rodar. Empresa com problema no emissor aparece nos registros (abaixo). O e-mail e o atendimento usam a saúde própria deles (fila parada).

O Docker **não reinicia sozinho** um contêiner só por estar `unhealthy`; ele reinicia quando o processo cai. Para um
`unhealthy` que não se resolve: `... restart <serviço>`. Coloque o monitoramento para avisar quando algum ficar assim.

## Emissor de cada empresa

A cada minuto o fiscal atende primeiro quem ainda não tem emissor, da espera mais antiga para a mais nova, e usa o tempo que
sobra para conferir as empresas prontas. A fila fica no banco: reiniciar o programa não perde a vez de ninguém.

Se o programa morrer à força no meio de uma empresa, só ela espera: a reserva dela vence em até 10 minutos e a rodada seguinte continua de onde parou.

Nos registros, procure:

- `EMISSOR_EM_ESPERA`: empresa sem emissor há mais de 1 hora, com o motivo. Repete de hora em hora até resolver. Até 10 empresas, uma linha
  por empresa; acima disso, uma linha só, com o total, o motivo mais comum e 10 ids.
- `EMISSOR_` com outro final: uma tentativa falhou, ou a chave de uma empresa pronta parou de valer.

## Uma cópia de cada

Suba **uma cópia** de cada programa. Se subirem duas por engano:

- financeiro, fiscal, operações, relatórios e rotinas de integrações: cada rotina de cada empresa tem uma trava no banco
  e uma marca de frequência; a segunda cópia encontra a trava e pula. Não duplica.
- contratos: a trava é por empresa; a segunda cópia pula a empresa que está sendo processada.
- webhooks, e-mail e atendimento: cada item da fila é reservado no banco antes do envio; a segunda cópia pega outro item.

A trava protege, mas duas cópias gastam conexões à toa e dificultam ler os registros.

## Como parar e voltar

- Parar um: `... stop <serviço>`. Voltar: `... start <serviço>`.
- Ao parar, cada programa termina o que está em andamento (a rotina da empresa em curso, sem começar outra) antes de
  sair. O Docker dá 60 segundos.
- Se um programa for derrubado no meio de uma rotina (queda da máquina, por exemplo), a trava dele vence em até
  10 minutos. A rotina daquela empresa só volta a rodar quando vencer a marca de frequência; numa rotina diária, isso
  pode ser só no dia seguinte.
- Voltar para a versão anterior: parar tudo, subir a imagem anterior na mesma ordem. Migração de banco não volta sozinha.
