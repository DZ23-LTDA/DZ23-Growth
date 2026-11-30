# Execução auditada por Agente Sofia

## Contrato

`POST /api/agents/:agentId/test` executa um teste conversacional real usando o
provider de IA configurado para a empresa autenticada. O endpoint exige
`workspace:data:write`, limita a mensagem a 4.000 caracteres e aplica rate
limit de 20 execuções por minuto.

O agente é resolvido em `workspace_records` somente por
`tenant_id + company_id + resource=agents + id`. Um identificador de outra
empresa é indistinguível de um inexistente e retorna `404`.

## Segurança operacional

- O teste não possui ferramentas e não envia mensagens nem altera dados do
  negócio, independentemente do nível de autonomia configurado.
- O prompt de sistema define limites imutáveis antes das instruções delimitadas
  do agente. Tentativas de sobrescrever isolamento ou habilitar efeitos
  colaterais devem ser recusadas.
- O provider é resolvido pelo cofre tenant/company existente e somente depois
  usa o provider server-side configurado como fallback.
- Falha ou ausência do provider retorna erro visível; nunca há resposta de
  sucesso local ou fallback textual fabricado.

O teste conversacional permanece deliberadamente sem efeitos. Ferramentas usam
um contrato separado e fail-closed: `POST /api/agents/:agentId/tools/:toolName/execute`.
Cada definição declara schemas Zod de entrada e saída, reversibilidade, efeito
externo e permissão. O registro inicial contém `tasks.create` (interna e
reversível) e `whatsapp.send_text` (externa e irreversível). Nenhuma é habilitada
por padrão; o grant é exclusivo de `tenant + company + agent + tool`.

## Aprovação, limites e recuperação

- `irreversível OU efeito externo` deriva `human_required`; apenas
  `reversível E interna` executa diretamente. A classificação não é configurável.
- A fila guarda explicação operacional, hashes e payload cifrado AES-256-GCM.
  Credencial, mensagem e resultado nunca retornam nas APIs de fila/histórico.
- A aprovação registra ator e horário e expira em 30 minutos. WhatsApp só chama
  o adapter provider-backed depois da aprovação.
- A chave de idempotência é única por empresa. Repetição devolve a mesma
  operação e não repete o efeito.
- Limites por tenant e agente cobrem execuções/hora, unidades de custo/hora e
  concorrência. Excesso bloqueia e audita.
- O kill switch persistido interrompe os `AbortSignal`s ativos imediatamente,
  inclusive o `fetch` do WhatsApp, sem deploy/restart. Operação falha interna é
  retomável; ação externa falha é cancelável para evitar duplicação incerta.
- A tela Agentes > Operações administra grants, execução, aprovações, histórico,
  retomada/cancelamento e kill switch.

## Auditoria

`agent_execution_audit` registra toda execução concluída, falha de provider e
negação por agente inativo ou fora do escopo. Conteúdo de entrada e saída não é
persistido: somente SHA-256, provider/model, duração, ator, request ID e código
de erro.

A trigger `enforce_agent_execution_scope` impede que uma auditoria com
`agent_id` referencie um agente de outro tenant/company. A migração
`20260725230000_agent_execution_audit` possui down reversível.

A migração `20260726030000_agent_tools` adiciona grants, limites, kill switch,
operações e eventos de auditoria. Payload e saída ficam cifrados; os eventos
guardam somente SHA-256. Triggers recusam grants e operações que apontem para
agente fora do tenant/company.
