# Onda 1 — Evidência sanitizada Evolution → Sofia

## Escopo

Registro operacional sanitizado da prova direcionada do fluxo Evolution → Sofia.
Contatos, credenciais e identificadores completos foram deliberadamente omitidos.

## Resultado observado

- A instância Evolution estava no estado `open`.
- O webhook estava habilitado e a rota company-scoped estava ativa.
- Um inbound real foi localizado e recebido pelo fluxo.
- A Sofia processou a mensagem recebida.
- O envio da resposta falhou com `SOFIA_EVOLUTION_RECIPIENT_UNSUPPORTED`.
- A causa observada foi um destinatário de grupo (`@g.us`), não suportado pelo
  contrato de resposta validado nesta prova.

## Verificação automatizada direcionada

- Quatro arquivos de teste direcionados foram executados.
- Trinta e oito testes passaram.

## Evidência externa ainda pendente

Para concluir a prova de entrega ponta a ponta, falta somente:

1. enviar uma mensagem direta, de um destinatário que não seja grupo;
2. capturar o identificador da mensagem confirmado pelo provider, de forma
   sanitizada no relatório.

Essa pendência não deve ser substituída por inbound simulado nem por estado de
sucesso local na interface.
