# Cadastro e renovação após pagamento

O cadastro de contato já é automático. A página pública cria lead, cliente, assinatura pendente e pedido numa transação, após conferir o catálogo e recusar a alteração de uma conta existente sem autenticação. O WhatsApp registra o novo contato e mantém o estado da conversa. Isso não libera acesso nem comprova pagamento.

O Mercado Pago é consultado pelo reconciliador existente. A confirmação precisa corresponder ao comerciante, à cobrança, ao cliente, à assinatura, à moeda e ao valor. O registro financeiro e o job operacional são idempotentes. Repetir uma confirmação não cria uma segunda assinatura nem uma segunda execução.

## Renovação automática existente

Uma renovação pode dispensar a aprovação individual somente quando a política automática previamente validada a autoriza. O sistema confere propriedade da conta, lista, vínculo único, plano, duração, preço, pagamento observado, crédito e validade resultante. A política nunca concede autorização para uma venda nova. A aprovação global continua preservada para os demais casos.

A recuperação contempla jobs elegíveis em `awaiting_approval` e em `queued`, com `READY` e zero tentativas. Isso recupera a interrupção entre a reserva no banco e o envio ao BullMQ. O worker usa o identificador estável `renewal-recovery-<job-id>`; a reserva atômica no banco impede que duas mensagens de fila executem a mesma renovação.

Se esse identificador já estiver na fila em estado `failed`, o worker retoma o mesmo job com `retry('failed')` somente após a revalidação da elegibilidade no banco. Jobs ativos ou pendentes não são reenviados. Um registro concluído ou inconsistente ao lado de uma reserva ainda pronta segue para revisão humana, sem ser contabilizado como recuperado.

## Primeiro acesso no BitPanel

A criação inicial ainda exige aprovação. Não existe uma política validada de criação automática de novas listas equivalente à política de renovação. Ligar modos ou retirar um checkbox de aprovação não deve ser apresentado como comprovação dessa autorização.

Para o cadastro aprovado, `verifyProvisioningExecutionBinding` confere o pagamento real observado pelo provedor, a reserva operacional, o login, a cobrança, o plano, a duração e o valor imediatamente antes da criação e novamente na transação que salva o resultado. Pausa, reembolso, mudança de cadastro, alteração de plano ou vínculo ambíguo interrompem a operação.

Encontrar um login já existente no BitPanel leva à revisão humana. Esse resultado não autoriza adotar a conta nem consultar e entregar sua senha. Uma criação nova precisa retornar o login esperado, um identificador de lista válido e a validade esperada. Falha ou resultado incerto segue para `manual_review` / `HUMAN_ACTION_REQUIRED`, com evento e auditoria existentes; não deve ser repetido como nova criação.

## Indicadores disponíveis

`GET /api/admin/agents` retorna os seguintes campos em `metrics`, calculados dos registros persistentes:

- `registrations`: contatos `landing_page` ou `whatsapp_qr` criados nas últimas 24 horas; não representa acessos liberados.
- `registration_pending`: vendas novas pagas com job pronto, sem tentativa, aguardando aprovação ou fila.
- `registration_reviews`: vendas novas pagas em falha ou revisão humana.
- `renewal_reviews`: revisões dos jobs operacionais existentes, incluindo `manual_review`. Pode incluir as criações iniciais acima; não somar os indicadores como um total de pessoas distintas.

## Validação desta alteração

Os testes usam PGlite e provedores sintéticos, sem rede, cobranças ou mensagens reais. Eles cobrem confirmação repetida, interrupção antes da fila, reserva única, reembolso entre etapas, falta de comprovação do provedor, pausa, mudança de preço/login e conflito de lista com outro cliente. A validação não substitui um preflight real do BitPanel nem autoriza ativar modos de produção.
