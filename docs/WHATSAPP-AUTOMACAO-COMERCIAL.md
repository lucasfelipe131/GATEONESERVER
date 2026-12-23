# Atendimento, contratação e renovação pelo WhatsApp

O WhatsApp QR conectado ao GATE usa o atendimento compartilhado do Core. O assistente se identifica como virtual, apresenta os valores do catálogo por ciclo, conserva o contexto e respeita pedidos de atendimento humano. A IA não confirma pagamentos nem declara um acesso liberado sem resultado operacional verificado.

## Contratação inicial pelo canal autenticado

O gateway QR registra o contato e a sessão antes de encaminhar a conversa ao Core. Um contato sem assinatura pode conferir uma oferta e confirmar a contratação pelo próprio WhatsApp:

1. `CONTRATAR MENSAL`, `CONTRATAR TRIMESTRAL`, `CONTRATAR SEMESTRAL` ou `CONTRATAR ANUAL` apresenta o plano ativo, o valor total e o período. Essa etapa não gera cobrança.
2. `CONFIRMAR CONTRATAÇÃO` confirma a proposta apresentada e prepara um link seguro do Mercado Pago. A oferta expira em 30 minutos; mudança de plano, preço ou duração exige nova conferência.
3. `CONSULTAR CONTRATAÇÃO` recupera o mesmo pedido. Mensagens repetidas ou concorrentes não devem criar outra assinatura ou outro checkout. Um resultado incerto é conciliado pela referência existente.
4. `CANCELAR CONTRATAÇÃO` descarta apenas uma proposta ainda não consumida. Um pedido com pagamento preparado segue para a equipe, sem cancelamento ou troca silenciosa de cobrança.

A assinatura inicial fica pendente. O pagamento é confirmado pelo provedor; o primeiro acesso ainda depende da preparação e aprovação operacional existentes. O cadastro público preserva a proteção contra telefones já registrados. Nenhum login informado na conversa comprova vínculo com uma conta existente.

O checkout usa exclusivamente o motor real `LiveBillingAutomation`, com as credenciais já configuradas. Falta do motor real, pausa, saída, atendimento humano ativo ou identidade em revisão bloqueiam a contratação automática. A configuração não habilita um pagamento simulado como alternativa.

O Cloud API usa o mesmo runtime quando configurado, mas não cria automaticamente a identidade de um interessado sem cadastro. Nesse caso, o atendimento informa a necessidade de cadastro/conferência pela equipe; não gera cobrança para uma identidade presumida.

## Clientes existentes e renovação

Pedidos de pagamento e renovação de assinaturas existentes mantêm a jornada autoritativa anterior. O sistema consulta pagamento, assinatura, vínculo com a lista e resultado no BitPanel. Um comprovante enviado pelo cliente não confirma pagamento.

A renovação automática exige conexão BitPanel válida e política atual validada para o cliente e o plano. A proteção global `renewal_requires_approval=true` permanece como fallback; a política concede apenas as exceções comprovadas. Vendas iniciais não recebem essa exceção de renovação.

No diagnóstico de 23/12/2026, o QR estava conectado e as respostas de IA estavam habilitadas, mas a renovação estava desativada e o teste BitPanel terminou por demora ou incompatibilidade de tela. O adapter passa a identificar explicitamente a rota `/lines` como layout ainda não validado. Reconhecer essa rota não comprova autenticação, ID ou proprietário, e não autoriza renovação.

## Operação

- `ATENDENTE` mantém prioridade e o bot respeita o encaminhamento ativo. A retomada segue o mecanismo existente do GATE.
- `SAIR` interrompe o contato automático. Uma saudação posterior não restaura o consentimento.
- Valores e durações vêm do catálogo ativo, sem descontos, testes gratuitos ou promessas inventadas.
- O gateway precisa de `GATE_GROWTH_CORE_ENABLED=true`; o Core precisa de `AI_GROWTH_ENABLED=true`. A IA semântica requer a configuração OpenAI existente e a opção de IA no WhatsApp.
- O journal durável do gateway permanece ao lado do diretório de autenticação. Sem `AUTH_DIR` explícito, ambos ficam no volume `/data`; uma configuração explícita mantém seu caminho anterior.
- Confirmar conexão pelo painel ou pelo campo `whatsapp` de `/health`, e não apenas pelo HTTP 200. O estado `connected` comprova a sessão naquele instante, não uma venda ou renovação real.

Os testes locais usam dados e provedores sintéticos. Não representam mensagens entregues a clientes, pagamento real ou renovação executada no BitPanel.
