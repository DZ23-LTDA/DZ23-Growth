# Política de retenção e exclusão

> **Para a dona e o contador confirmarem.** Os prazos abaixo são os que o sistema usa hoje. São valores técnicos,
> baseados no mínimo legal citado em cada classe, e ainda não foram validados por contador ou advogado. O expurgo
> automático só roda de verdade depois dessa confirmação (`PRIVACY_RETENTION_MATRIX_RATIFIED=true`); sem ela, simula.

O lugar único dos prazos é `backend/api/src/privacy/retention/retention-policy.ts`. Mudou o prazo: versão nova lá.

## O que é guardado por lei ou por obrigação

| O quê | Por quanto tempo | Depois |
| --- | --- | --- |
| Títulos a pagar e a receber | até 31/12 do 5º ano depois da última baixa, cancelamento ou renegociação | anonimiza |
| Baixas, estornos e razão | 31/12 do 5º ano do fato, ou a guarda do título ligado (o maior) | não apaga linha isolada |
| Extrato bancário | 31/12 do 5º ano do lançamento, ou a guarda do título ligado | apaga o arquivo |
| Nota fiscal e XML | 31/12 do 5º ano depois da autorização | a definir com o contador |
| Contrato e autorização de Pix Automático | 31/12 do 5º ano depois do fim | anonimiza |
| Fotos e assinatura da ordem de serviço | 5 anos depois do fechamento | apaga o arquivo |
| Aviso bruto do provedor de cobrança | 180 dias | fica só o resumo |
| Registro técnico e de acesso | 6 meses | apaga |
| Trilha de auditoria | o maior prazo dos documentos auditados | não apaga |
| Arquivo de relatório exportado | 7 dias | apaga |
| Tarefa, projeto, agenda, conversa, artigo, automação, assistente e relatório que a pessoa excluiu | 90 dias depois da exclusão (proposta) | hoje só conta; apaga de vez, em lotes, quando o prazo for confirmado na configuração |
| Texto antigo de conversa da equipe com a Sofia, já retirado das listas | 90 dias depois de retirado (proposta) | igual à linha de cima |

Título em aberto, cobrança viva, parcelamento, contrato vivo ou processo suspendem o prazo: nada vence enquanto durarem.

O que foi excluído e está ligado a nota, financeiro, contrato, compra, estoque, venda, documento ou cadastro não entra nos 90 dias: segue o prazo
da sua linha. Processo aberto na empresa suspende os 90 dias de tudo, porque o registro excluído não diz de quem é.

Apagar de vez já está pronto e vem desligado. Para funcionar, os prazos têm de estar confirmados em dois lugares: na configuração do servidor
(`PRIVACY_PURGE_MODE=real` e `PRIVACY_RETENTION_MATRIX_RATIFIED=true`, as duas juntas) e dentro do banco, na tabela
`dz23_private.privacy_purge_confirmation`, que só o papel da migração lê e grava. Faltando qualquer uma, nada sai. Depois do sim da dona e do
contador, quem administra o banco grava as duas marcas, com o próprio nome e a hora:

```sql
UPDATE dz23_private.privacy_purge_confirmation
   SET real_mode = true, matrix_ratified = true, confirmed_by = '<nome de quem confirmou>', confirmed_at = now();
```

Antes de ligar, veja quanto há do texto antigo da equipe e desde quando (no banco, com o papel da migração). A rotina diária também registra, por
empresa, quantos já venceram e quantos um processo segura:

```sql
SELECT source, count(*), min(moved_at) FROM dz23_private.seg_team_chat_texts GROUP BY source;
```

O texto eliminado não volta: a volta da migração que o guardou devolve só o que ainda estiver lá. Para recuperar algum, só pela cópia de segurança
daquele período.

Para desligar, o mesmo comando com `false` nas duas. Ligado, sai só o que venceu, um lote por vez, e fica a prova de cada item: identificador, prazo e data, sem nome nem conteúdo.

## O que acontece quando alguém exclui

| O quê | Na hora | O que ainda fica |
| --- | --- | --- |
| Tarefa, projeto, automação, assistente e relatório | sai das telas, da busca, dos relatórios, das exportações e da API; na linha do tempo fica "Registro excluído", sem o nome | registro marcado como excluído no banco e trilha |
| Artigo da base de conhecimento | sai das telas, da busca, da API e da memória da Sofia | registro marcado como excluído no banco e trilha |
| Conversa de atendimento | sai das telas, da busca, da API e da memória da Sofia | registro marcado como excluído no banco e trilha |
| Documento anexado | arquivo apagado; link compartilhado e link novo deixam de funcionar | dados do documento (nome, tamanho) e trilha; a pedido do titular, o nome também sai |
| Link de arquivo já aberto | vale no máximo 15 minutos | nada |
| Cliente a pedido dele (LGPD) | cadastro anonimizado; mensagens, arquivos enviados, fila humana e memória da Sofia ligados ao telefone dele são apagados; envio que ainda não saiu é cancelado | veja a lista abaixo |

Artigo editado ou despublicado também sai da memória da Sofia na hora. Se o índice estiver fora do ar, o trecho antigo pode ficar
nele, mas a Sofia confere o artigo no banco antes de usar: responde com o texto de hoje, ou não usa.

### O que fica depois do pedido do cliente, e por quê

| O quê | Por quê |
| --- | --- |
| Notas, títulos, baixas, contratos com cobrança | guarda fiscal e contábil (LGPD art. 16, I); prazos da primeira tabela |
| A linha da conversa e das mensagens, sem texto, nome, telefone ou arquivo | conta atendimento e prazo de resposta; não identifica ninguém |
| Motivo da decisão da venda sem internet, sem nome, documento, telefone ou e-mail da pessoa | prova de quem decidiu e por quê |
| Quem atendeu, quando e o quê fez (trilha) | prova do que a empresa fez; não guarda o texto da mensagem |
| Código do aviso já recebido do provedor | evita gravar a mesma mensagem de novo; sem texto. Pode conter o número em forma codificada |
| O que quem trata os pedidos conferiu e disse que não é da pessoa | é de outra pessoa. A resposta do pedido diz quantos itens foram mantidos |
| Cópia no aparelho e no provedor de mensagens | fora do sistema: a empresa precisa apagar lá |

### O que pode ser de outra pessoa

Nem sempre dá para saber sozinho se uma conversa é da pessoa que pediu. Fica em dúvida: número ou conversa que também está em outro
cadastro; número parecido, sem DDD ou com dígitos a mais; número ou e-mail só digitado no chat do site ou informado por uma
integração; e registro antigo da Sofia sem a empresa marcada.

Número de outro país só é certo com o + e o código do país na frente (+351 912 345 678). Sem o +, o que não é claramente
um telefone brasileiro entra na lista para a pessoa decidir. Atenção: se o número sem o + for igual a um telefone brasileiro, com DDD, ele é
lido como brasileiro. Confira a ficha de quem é de outro país antes de apagar.

Nada disso é apagado na hora. O pedido mostra **Falta decidir**, com a lista, em Privacidade > Pedidos de titulares e na ficha da pessoa.
Quem aprova pedidos de privacidade escolhe em cada item: "É desta pessoa, apagar" ou "Não é, manter". A decisão fica na trilha. O pedido
só termina quando a lista acaba, e o prazo de 15 dias continua contando.

Telefone do cadastro que não dá para ler também entra na lista: informe o número certo e o sistema procura as conversas dele, ou siga sem
ele; antes de seguir, a tela mostra o que fica de fora. A resposta ao titular só diz que uma conversa foi apagada depois de conferir que ela
saiu da caixa de entrada, do histórico e da memória da Sofia. Ela também diz quantas ficaram guardadas, quantos telefones ficaram sem procurar
e por quê, se o cadastro não tinha telefone ou e-mail e se a memória da Sofia estava desligada. Arquivo usado também em outra conversa continua nela.

### Quando o número de telefone muda de dono

A operadora pode passar o número de um cliente para outra pessoa. Quando a equipe souber disso, abra a conversa e escolha **Este número mudou de
dono**. O histórico até ali fica separado, só para consulta, ligado ao cliente antigo. A próxima mensagem do número abre uma conversa nova, vazia, e
a Sofia não usa nela nada do dono anterior: nem mensagens, nem cadastro, nem memória. No chat da equipe e no resumo do painel, ela também deixa de
trazer as conversas, as tarefas e as lembranças separadas, e não acha mais ninguém por esse número. A ficha do dono anterior continua nos clientes, e a
Sofia ainda a encontra pelo nome, sem o número. O que ainda não tinha saído para o número é cancelado.

Quem pode: quem edita conversas e vê todas elas. A troca fica na trilha, sem o número, e quem aprova atendimento recebe um aviso no sino por 7 dias.

**Foi engano?** Dá para desfazer em até 30 dias, na própria conversa: ela volta para o número, como estava. Mensagem que tinha sido cancelada não
volta para a fila. Não dá mais para desfazer quando parte do histórico foi apagada a pedido da pessoa ou quando o número já mudou de dono outra
vez; neste caso, desfaça primeiro a troca mais nova. Desfazer também fica na trilha.

**Para processo, nada muda.** A separação vale só para o atendimento e para a Sofia. O processo registrado pelo número, antes ou depois da troca,
continua achando as conversas que ele teve. Se não der para saber de quem era cada uma, ficam guardadas as de todos.

O que o sistema não faz sozinho:

- não descobre a troca: depende de a equipe avisar. Mensagem do novo dono que chegou antes do aviso fica no histórico antigo;
- não muda o cadastro. Enquanto o número estiver na ficha do cliente antigo, cobranças e avisos continuam indo para ele. A tela mostra em
  quais fichas o número está: tire de lá;
- se a pessoa nova já estava cadastrada com o número antes do aviso, a Sofia também não a reconhece por ele.

No pedido do cliente antigo, as conversas separadas dele são encontradas. Conversa nova no mesmo número entra na lista do que falta decidir.

### Processo em andamento com o cliente

A conversa e os documentos podem ser prova (LGPD art. 16, I, e art. 7º, VI), e depois de apagados não voltam. Por isso, registre o
processo na aba Privacidade da ficha da pessoa: na Justiça, administrativo, fiscalização, parcelamento de impostos ou outro. Quem pode:
quem aprova pedidos de privacidade.

Enquanto houver processo aberto da pessoa, ou de uma nota, título, contrato ou venda dela, o apagamento espera. O sistema confere no
começo e de novo antes de cada etapa sem volta. O pedido aparece como **Aguardando**, com o motivo, e a tela traz a resposta pronta para o
titular: parte dos dados fica guardada por exigência legal. Quem só acompanha os pedidos vê que está aguardando, sem dizer por qual processo.

A espera também vale para o que se apaga no dia a dia: o "esquecer" da Sofia (inclusive a tentativa seguinte de um que ficou pela metade),
excluir uma conversa ou tirar mensagem dela, excluir arquivo de conversa, anexo de título e foto de ordem de serviço. O que nasceu de uma
conversa e está na memória da Sofia segue a pessoa da conversa; sem achar de quem é, qualquer processo aberto da empresa o segura.

O processo guarda os telefones que a pessoa tinha ao ser registrado e os que ela vier a ter até ele acabar. Corrigir o telefone do
cadastro continua livre, e as conversas do número antigo continuam guardadas. Encerrado o processo ou anonimizada a pessoa, esses
telefones são apagados. Se o telefone mudou antes do registro, informe o número antigo ao registrar o processo. Com os e-mails é igual: trocar
o e-mail do cadastro não solta a conversa ligada ao antigo.

A conversa segue todas as pessoas que ela alcança: a que a equipe ligou a ela, a dona do número, quem tem o número num contato, quem o tem
guardado num processo e quem tem o e-mail informado nela. Basta uma delas ter processo aberto para a conversa, os arquivos e a memória dela ficarem. No pedido de outra pessoa,
essa conversa entra na lista do que falta decidir: dá para manter, e apagar só depois de encerrado o processo.

Telefone que não dá para ler não guarda conversa nenhuma. A aba Privacidade avisa qual é: corrija na ficha, com DDD ou, se for de outro país, com + e o código do país.

Também esperam: trocar ou tirar o número, o cliente ou o cadastro ligado a uma conversa; trocar o cliente de uma ordem de serviço; e
excluir documento da empresa. O documento não diz de quem é, então qualquer processo aberto na empresa o segura.

Que existe processo só aparece na trilha para o dono e para quem trata os pedidos de privacidade.

O apagamento continua sozinho quando o processo é encerrado. Quem administra pode decidir seguir antes, escrevendo o motivo; a decisão
vale só para os processos mostrados na tela, e a trilha cita cada um. Se a lista mudou enquanto a pessoa decidia, nada é apagado e a tela
mostra a nova. O que já tinha sido apagado antes do registro não volta.

Processo que não foi registrado não segura nada: registre assim que souber dele.

### Se algo falhar no meio

O apagamento anda por etapas. Primeiro o banco: cadastro, mensagens e fila, tudo de uma vez. Depois a memória da Sofia e cada
arquivo. O que já foi apagado não volta e não se repete.

Se a memória ou um arquivo não confirmar, o pedido fica **Incompleto**, à vista em Privacidade > Pedidos de titulares e na ficha da
pessoa. O sistema tenta de novo sozinho: em 5 minutos, depois em 10, 20, até de 6 em 6 horas, e conclui o pedido quando terminar. A
tela também tem "Tentar agora". Enquanto estiver incompleto, ninguém conclui o pedido à mão, e o prazo de 15 dias continua contando.

Se a memória já estiver desligada no servidor quando o pedido é feito, ele conclui, e a resposta diz que ela não foi conferida. Se for
desligada depois, com o apagamento em andamento, o pedido continua Incompleto e tenta de novo até ela voltar.

## Cópias de segurança

O que foi excluído continua nas cópias antigas até elas vencerem. Não se apaga um registro de dentro de uma cópia. Por isso o sistema
anota cada apagamento num registro que fica fora do banco, e uma cópia restaurada só pode ser liberada depois de refazer todos.

**O que é anotado.** Que tipo de coisa foi apagada, de que empresa, o identificador dela, um resumo que não volta ao original e a hora. Nenhum
nome, telefone, e-mail ou texto. Como o identificador ainda aponta para uma pessoa enquanto existir uma cópia com ela, o registro é **dado
pseudonimizado**, não anônimo, e tem acesso e prazo próprios. Entram: registro excluído no dia a dia, documento, arquivo, conversa, linha da Sofia e cadastro anonimizado.

Pelo mesmo motivo, o registro anota também o que mudou no acesso: a **troca de senha**, o **vínculo que acabou ou voltou** a valer com uma empresa, a
**troca de papel**, a mudança de um **perfil de acesso** e o **aplicativo autenticador** ligado ou desligado. Só o identificador (da pessoa, do vínculo ou
do perfil) e a hora, nunca a senha, um resumo dela, o segredo do aplicativo, qual papel ou o nome. Sem isso, a cópia devolveria o acesso antigo.

**Onde fica.** No banco e num arquivo à parte, que a rotina `dz23-registro-apagamentos` leva a cada 5 minutos para fora do servidor. As
linhas são encadeadas e o registro é assinado com uma chave que fica só no servidor: linha tirada, trocada ou cortada aparece na conferência,
mesmo para quem refizer o resumo do arquivo. Quem tem acesso total ao servidor tem a chave; contra isso valem as cópias de fora.

**Quem acessa.** No banco, só o papel da migração: o sistema em uso não lê nem grava a tabela. No servidor, só o root (pasta 0700, arquivos
0600). A cópia de fora fica com quem cuida das cópias de segurança, na mesma conta restrita. Serve só para refazer, numa cópia restaurada, o que mudou depois dela.

**Por quanto tempo.** Enquanto existir alguma cópia de segurança que possa trazer o dado de volta. Vencida a última cópia anterior a um
apagamento, a linha dele não serve mais. A eliminação das linhas vencidas entra quando o prazo das cópias for confirmado (item 3 de "A confirmar").

**Ao restaurar.** Com o sistema fechado ao público, rode `privacy-erasures.js restaurado` e depois `reaplicar`. Ele refaz pelo mesmo caminho do apagamento
original o que a cópia trouxe de volta e confere um por um. Faltou algum, o arquivo está incompleto ou não foi
encerrado com o sistema parado: o comando recusa e diz o que falta. Até ele liberar, o banco não exporta nem encerra registro, e a
Administração Master mostra um alerta. Toda restauração, inteira ou parcial, começa pelo comando `restaurado`: a parcial, a
imagem do disco e a cópia inteira de antes da migração `20261229000710` não se reconhecem sozinhas. A data sozinha não prova nada, e data no futuro é recusada. O passo a passo está em `docs/disaster-recovery-runbook.md`.

O registro diz de que sistema é. O comando só refaz a partir do registro deste sistema e com tudo o que o banco já conhece; se não for assim, recusa
antes de gravar qualquer coisa. O que só o banco sabe entra no registro quando quem opera confirma por escrito.

## Arquivos que o cliente manda à Sofia

Cada arquivo tem uma linha no banco, criada antes de ele ser gravado: empresa, mensagem, contato, tamanho e prazo. Ele é apagado junto com a
mensagem, com a conversa ou no pedido do titular. Processo aberto segura o arquivo; se o armazenamento falhar, o apagamento fica na fila e tenta de novo.
Prazo proposto: 1 ano (a validar). A rotina diária conta quantos passaram dele, mas não apaga nenhum.

O arquivo recebido antes dessa regra não tem linha. `npm run storage:orphans -- listar` separa dois grupos. O que uma conversa não excluída ainda cita
está em uso: aparece à parte, com o endereço, para alguém tratar um a um, e nenhum comando o apaga. O que não tem linha nem
conversa que o cite vai para a lista. `listar` só lê: não apaga nem grava nada no banco. `apagar` pede a quantidade exata dela, feita há pelo menos 24 horas, confere cada um de novo na hora e não
apaga o que tiver dono ou estiver em conversa. Se a empresa tem processo aberto, nenhum
arquivo dela sai. A lista pode ter nome de cliente no nome do arquivo: apague-a no fim.

## Prazo das cópias

O prazo das cópias locais é definido em `DZ23_BACKUP_RETENTION_DAYS` (em dias). O valor 0 desliga a limpeza automática: defina
o prazo antes de usar em produção.

## A confirmar

1. Os prazos da primeira tabela e o destino da nota fiscal depois do prazo (contador).
2. Prazo para apagar de vez o que foi excluído no dia a dia (tarefas, conversas, artigos e afins). Proposta: 90 dias. A rotina diária já conta
   quantos passaram do prazo, mas não apaga nenhum. Apagar de vez está pronto e desligado; a confirmação liga.
3. Prazo das cópias de segurança. Proposta: 7 diárias, 8 semanais e 12 mensais.
4. Prazo de inatividade para anonimizar cadastro sem nenhum vínculo.
5. Se o processo segura todos os dados da pessoa ou só os ligados a ele, e por quanto tempo depois de encerrado (advogado e contador).
   Hoje segura todos, e solta no encerramento.
6. Prazo para apagar o código dos avisos do provedor. Proposta: 180 dias, o mesmo do aviso de cobrança.
7. Prazo do arquivo que o cliente manda à Sofia. Proposta: 1 ano, contado do recebimento.
