# Ollama autosserviço

O DZ23 permite que cada empresa conecte seu próprio Ollama para as respostas da
Sofia. Uma conexão do cliente tem prioridade sobre a IA gerenciada do DZ23. Se
uma conexão BYOK estiver ativa e falhar, a requisição falha fechada e não
transfere silenciosamente o custo para o provedor gerenciado.

## Requisitos do endpoint

O Ollama não deve expor a porta nativa `11434` diretamente à internet. Publique-o
atrás de um reverse proxy com:

- HTTPS válido na porta 443;
- autenticação `Authorization: Bearer`;
- um hostname DNS público;
- acesso aos endpoints `/api/tags` e `/api/chat`;
- limites de requisição e conexão no proxy.

O DZ23 rejeita HTTP, portas alternativas, credenciais na URL, query string,
fragmento, caminhos-base e hostnames que resolvam para qualquer endereço
privado, local, reservado, de documentação ou metadata.

## Contrato

`PUT /api/integration-connections/ollama/credentials`

```json
{
  "credentials": {
    "baseUrl": "https://ollama.empresa.example",
    "model": "llama3.2:latest",
    "bearerToken": "token-configurado-no-reverse-proxy"
  }
}
```

A operação exige autenticação e permissão de administração da empresa. O token
e o modelo são armazenados no cofre criptografado. O token nunca aparece na
resposta, nos logs ou nos eventos de auditoria.

Durante a conexão e em cada reteste, o DZ23:

1. resolve todos os registros A/AAAA;
2. rejeita a operação se qualquer endereço não for público;
3. fixa um endereço aprovado na conexão TLS, preservando Host, SNI e validação
   do certificado;
4. chama `/api/tags` sem seguir redirecionamentos;
5. confirma a correspondência exata do modelo informado.

O teste posterior usa
`POST /api/integration-connections/ollama/test`. A revogação usa
`DELETE /api/integration-connections/ollama`.

## Proteções no runtime

As chamadas da Sofia repetem a resolução e o pin de rede em cada operação para
impedir DNS rebinding. O transporte aplica deadline absoluto, bloqueia
redirecionamentos, limita o corpo enviado e a resposta recebida e aceita apenas
os endpoints Ollama previstos. Prompt, saída e `num_predict` também possuem
limites próprios. A resolução da credencial sempre usa o par
`tenantId + companyId` obtido do contexto autenticado da conversa.

O runtime limita quatro gerações simultâneas por empresa com leases atômicos
no Redis, compartilhados entre réplicas da API e com expiração automática.
Cada geração registra apenas provider, escopo, resultado e código de erro na
auditoria; prompts, respostas, token e URL nunca são gravados nesse evento.
