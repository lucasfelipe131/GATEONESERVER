# Agentes do GATE e publicações no Instagram

O GATE usa o mesmo orquestrador de conversa no Core/QR e, quando a nova esteira está habilitada, no WhatsApp Cloud API. Os agentes recebem somente as ferramentas e os dados necessários para sua tarefa. A IA interpreta o pedido e ajuda na redação; confirmação de pagamento, execução de renovação e confirmação de acesso continuam no motor operacional existente.

## Jornada implementada

1. **Captação:** o interessado inicia uma conversa ou chega à página `/captacao`. O agente pergunta o objetivo, aceita nome opcional, identifica o dispositivo e apresenta o catálogo ativo. O funil registra a etapa e o encaminhamento humano. Escolher um plano não concede acesso, não cria consentimento de marketing e não comprova pagamento.
2. **Atendimento:** respostas curtas, uma pergunta por vez, continuidade do assunto e identificação como assistente virtual. Pedidos humanos têm prioridade. Um encaminhamento ativo interrompe as respostas automáticas, preservando apenas a confirmação inicial vinculada ao próprio encaminhamento. SAIR revoga o contato; uma saudação posterior não restaura a permissão.
3. **Renovação:** reutiliza a cobrança existente, acompanha a confirmação oficial e usa a política automática validada para clientes elegíveis. O executor confere vínculo de cliente, lista, assinatura, preço, créditos, pagamento conciliado e validade resultante. Comprovantes enviados pelo cliente não autorizam a execução.
4. **Conteúdo:** a OpenAI sugere uma legenda sem dados de clientes. Quando há uma oferta, nome, duração e preço são anexados pelo servidor a partir do catálogo atual. O editor confere o texto e a descrição da imagem antes de salvar e aprovar.
5. **Instagram:** rascunho → prévia da conta/imagem/legenda → confirmação de senha e aprovação → horário → criação do container → processamento pela Meta → publicação confirmada. O worker executa o calendário aprovado sem exigir que o painel fique aberto.

## Configuração e implantação

Aplicar as migrations `0011_ai_growth_agents.sql` e `0012_instagram_publishing.sql` pelo runner controlado, antes de iniciar o novo web e o novo worker. A `0011` permite registrar mensagens de interessados sem criar uma identidade de cliente. A `0012` acrescenta Instagram aos provedores de credenciais criptografadas. Preserve `COOKIE_SECRET`. Faça backup antes da aplicação. O catálogo de migrations do runner antigo não reconhece `0011`/`0012`: uma reversão deve preservar o novo catálogo e corrigir o código por uma nova versão, ou seguir um procedimento explícito de restauração. Não reinicie um build antigo sobre o banco migrado como tentativa de rollback.

Os recursos novos iniciam desativados:

```env
AI_GROWTH_ENABLED=false
INSTAGRAM_PUBLISHING_ENABLED=false
INSTAGRAM_LOGIN_TYPE=instagram
INSTAGRAM_GRAPH_VERSION=v27.0
INSTAGRAM_ACCOUNT_ID=
INSTAGRAM_ACCESS_TOKEN=
INSTAGRAM_MEDIA_ALLOWED_HOSTS=
```

Configure a conta profissional, o token, o modo de login e os domínios das imagens em **Configurações → Instagram profissional**. O token fica criptografado e não é devolvido pelo painel. `Testar conexão` faz somente leituras de identidade e de permissão de publicação; não cria posts. Para novos aplicativos Meta, use **Casos de uso → Gerenciar mensagens e conteúdo no Instagram → Personalizar → API setup with Unified login → Generate access tokens**, vincule `@gate.server` e gere o token da conta profissional. No GATE, selecione **Meta Unified Login / Facebook Login** para o token emitido nesse fluxo. Aplicativos antigos com Instagram Login continuam compatíveis e usam `instagram_business_basic` e `instagram_business_content_publish`; eles mantêm a opção **Instagram Login**. Confira as permissões efetivamente concedidas, incluindo publicação, e o ID profissional da conta antes de salvar. Os campos devem corresponder à modalidade de login e ao token efetivamente concedidos pela Meta.

**WhatsApp por QR no painel:** em Configurações, use a seção Conectar WhatsApp. O servidor web deve receber `GATE_ONE_WHATSAPP_ADMIN_TOKEN` pela referência Railway `${{gate-one-whatsapp.ADMIN_TOKEN}}`, apenas no mesmo ambiente do gateway. A chave permanece no servidor. A interface administrativa consulta o estado e solicita Gerar QR; a leitura pelo celular confirma o vínculo. O fluxo reutiliza a sessão e não oferece desconexão ou limpeza de autenticação. Não compartilhe a chave de produção com homologação.

Para o WhatsApp Cloud, configure Phone Number ID, WABA ID, token, segredo do app e token do webhook. O callback é `/webhooks/whatsapp`. A nova esteira só aceita mensagens assinadas do número configurado e dentro da janela de resposta; o worker confere novamente janela, destino, saída e atendimento humano antes do envio. Falha de fila ou processamento retorna erro recuperável ao webhook, com recibo durável e identificador estável para impedir repetição da ação.

Habilite `AI_GROWTH_ENABLED=true` no web depois da validação dos canais. A qualificação determinística continua disponível se a OpenAI ficar indisponível. A interpretação semântica opcional requer a chave OpenAI salva e `ai_whatsapp_enabled=true`. O serviço QR existente mantém sua sessão e seus segredos próprios. Antes de ativar captação por QR, valide o gateway atual com IDs estáveis, descarte de mensagens próprias/grupos e respeito a `suppress_reply`, saída e atendimento humano; a presença das variáveis não comprova essas condições. O runtime compartilhado bloqueia novos turnos sob pausa e suprime uma resposta que terminar depois da pausa, preservando a revogação de contato.

Habilite `INSTAGRAM_PUBLISHING_ENABLED=true` no web e no worker somente depois de testar a conta e conferir o calendário. `system_settings.global_pause` prevalece sobre o fallback do ambiente e bloqueia publicações e mensagens novas. Os controles financeiros não são alterados pela habilitação desses recursos.

## Política de renovação

Use o procedimento de validação existente em `scripts/customer-hub-activate.js`, com prova recente e vinculada ao commit, ao catálogo e ao BitPanel. No contexto real aprovado, `GATE_LIVE_BILLING_ENABLED=true` e `BILLING_AUTOMATION_ENABLED=false`: o segundo é o motor de simulação e não deve ser ligado em conjunto com o real. Mantenha `renewal_requires_approval=true`; a política automática concede exceções apenas aos casos elegíveis. A página **Agentes** confere ambiente, preços, duração, créditos e vigência da política para indicar sua prontidão. Esse indicador não substitui o teste de conexão nem as verificações por cliente.

## Limites editoriais e de publicação

- Este fluxo publica **uma imagem JPEG no feed** por item. Reels, Stories e carrosséis não estão implementados nesta versão.
- A URL deve ser HTTPS, pública, sem credenciais, porta, parâmetros ou fragmento, terminar em `.jpg` ou `.jpeg` e pertencer a um domínio autorizado. O GATE não baixa a URL fornecida. A Meta valida o arquivo antes da publicação.
- Mantenha o arquivo imutável. A aprovação vincula a URL e o texto; não é uma prova dos bytes de uma imagem que alguém substituir depois nesse endereço.
- O container é criado apenas quando o horário vence. Processamento é consultado em intervalos limitados. Timeout ou resultado incerto de um POST leva a revisão, sem republicação automática. **Conferir na Meta** usa somente GET para resolver uma publicação já confirmada pelo provedor.
- Alterar conta, modalidade de login, imagem ou legenda invalida a prévia. Campanhas ativas continuam visíveis para acompanhamento.
- Um ID aceito em uma mensagem WhatsApp não comprova entrega ou leitura. Testes sintéticos não comprovam publicação em conta real.

## Calendário editorial inicial para revisão

Perfil informado pelo responsável: **@gate.server**. A identidade e a permissão da conta ainda precisam ser confirmadas pela Meta. Proposta de três posts semanais, ajustável à preferência do responsável:

| Dia | Tema | Sugestão de legenda |
| --- | --- | --- |
| Segunda | Apresentação | Conheça o GATE. Converse com nosso atendimento para entender os planos e escolher o que faz sentido para você. Saiba mais pelo perfil. |
| Quarta | Renovação | Vai renovar seu plano? Fale com o GATE para consultar o vencimento e as opções de pagamento. A renovação é confirmada depois da verificação do pagamento e da conclusão do processo. |
| Sexta | Plano disponível | Quer conhecer as opções do GATE? Consulte o plano vigente e tire suas dúvidas com nosso atendimento. A oferta deve ser preenchida com os valores atuais do catálogo antes de aprovar. |

Esses textos são propostas locais. Não foram aprovados para uma conta, enfileirados ou publicados. Cada item do calendário precisa de uma imagem final e de uma prévia aprovada.

## Validação

Os testes cobrem captação pelos dois transportes, aliases de telefone, repetição de mensagens, concorrência, saída, encaminhamento humano, pagamento sem duplicação, permissões do painel, XSS e publicação incerta. Os scripts de UI usam dados fictícios, sem acesso a contas ou provedores reais. Após o deploy, use os verificadores Railway para saúde, acesso autenticado às telas e estado das filas. A ativação efetiva e o teste em um destinatário ou perfil real dependem de credenciais e conta conectadas.

Referências: [configuração oficial de Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started), [migração e compatibilidade com Instagram Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide), [publicação oficial do Instagram](https://developers.facebook.com/documentation/instagram-platform/content-publishing), [conta e campos da API](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user), [limite de publicação](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit), [saídas estruturadas da OpenAI](https://developers.openai.com/api/docs/guides/structured-outputs).
