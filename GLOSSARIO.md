# Glossário de linguagem do DZ23

Este arquivo define o texto de negócio usado nas telas. Termos técnicos continuam permitidos em código, logs protegidos e documentação para desenvolvedores, mas não em telas destinadas ao cliente.

| Termo técnico | Texto para a pessoa usuária |
|---|---|
| tenant / company scope | sua empresa |
| provider | serviço conectado |
| webhook | aviso automático |
| endpoint | endereço de conexão |
| API key / token | chave de acesso |
| payload | dados enviados |
| idempotência | proteção contra duplicidade |
| schema | formato dos dados |
| RLS / scoped | acesso isolado por empresa |
| deploy | atualização do sistema |
| hash | identificação protegida |
| fail-closed | operação bloqueada por segurança |
| SSE | atualização em tempo real |
| DLQ | itens que precisam de atenção |
| throttle / rate limit | limite de uso |
| instância Evolution | WhatsApp conectado por QR Code |
| Meta WhatsApp Cloud API | WhatsApp oficial |
| Traccar | rastreamento DZ23 |
| storage | arquivos da empresa |
| billing | plano e cobrança |

## Padrões de mensagem

- Erro: o que não foi possível concluir + motivo conhecido em linguagem simples + próxima ação.
- Vazio: o que aparecerá ali + por que ainda está vazio + botão para começar.
- Dependência: “Para usar X, primeiro faça Y” + atalho para Y.
- Destrutiva: o que será perdido + se pode ser recuperado + confirmação com verbo específico.
- Campo: rótulo de negócio + exemplo brasileiro ou máscara + explicação do formato quando inválido.

