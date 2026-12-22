# Métricas do Instagram e rascunhos de campanha

O coletor lê publicações próprias pela integração oficial da Meta. Armazena observações com a conta, modalidade de login, versão Graph, publicação, horário da coleta e execução de origem. O painel não usa números demonstrativos como métricas reais. Um rascunho sugerido pela IA não equivale a publicação, campanha enviada ou venda atribuída.

## Habilitação e permissões

Aplicar `0013_instagram_insights.sql` e configurar no web e no worker:

```dotenv
INSTAGRAM_INSIGHTS_ENABLED=false
AI_INSTAGRAM_CAMPAIGNS_ENABLED=false
```

As duas flags começam desabilitadas. O serviço reutiliza `INSTAGRAM_ACCOUNT_ID`, `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_LOGIN_TYPE` e `INSTAGRAM_GRAPH_VERSION`. Credenciais protegidas seguem a configuração existente. Não inserir tokens em logs, URLs de diagnóstico ou exemplos.

No **Meta Unified Login**, usar `INSTAGRAM_LOGIN_TYPE=facebook`, token BISU/SUAT e permissões efetivamente concedidas `instagram_basic` + **`instagram_manage_insights`**. A autorização anterior de publicação (`instagram_content_publish`) não comprova acesso às métricas. Uma nova permissão pode exigir nova autorização/token e, para contas de terceiros, Advanced Access/App Review. Para o Instagram Login antigo, a família correspondente é `instagram_business_basic` + `instagram_business_manage_insights`. [Requisitos oficiais de Insights](https://developers.facebook.com/documentation/instagram-platform/insights), [permissões Unified](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions).

`system_settings.global_pause` prevalece sobre o ambiente. Coleta e geração verificam a pausa efetiva no banco, inclusive durante o trabalho e antes de salvar um rascunho. A flag de publicação é independente: coletar métricas não habilita posts. `permissionVerifiedAt` só é preenchido após uma resposta válida de métricas; ter credenciais configuradas não confirma a permissão.

## Coleta e proveniência

O fluxo usa somente `GET` no host fixo `graph.facebook.com` ou `graph.instagram.com`, conforme o login:

1. Confere `/{accountId}?fields=id,username` e exige o ID configurado.
2. Lista publicações da própria conta em `/{accountId}/media`. No máximo duas páginas de 25 itens; considera publicações dos últimos 90 dias. Não segue URLs `paging.next`: usa apenas o cursor em um novo URL de host fixo.
3. Consulta `/{mediaId}/insights?metric=reach,views,likes,comments,saved,shares,total_interactions` para objetos principais de **feed**, incluindo imagem, vídeo de feed e carrossel principal. Reels, Stories e filhos de carrossel não são coletados nesta entrega.

O conjunto e os tipos de mídia constam na [referência oficial de métricas de mídia](https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media/insights). Em erro de parâmetro 100, o serviço consulta cada campo separadamente para preservar os valores suportados. Não substitui por `impressions` ou outros campos antigos. A ausência, o valor inválido ou a resposta ambígua permanece **null**, nunca zero. Zero só é armazenado quando retornado explicitamente pela Meta. Também preserva os nomes, períodos e valores normalizados recebidos; não guarda mensagens brutas de erro, cabeçalhos ou tokens.

Os campos solicitados têm período **lifetime**. O filtro de dias seleciona quando os posts foram publicados: não transforma os valores em interações ocorridas dentro daquele intervalo. Alcance é estimado; `views` e `total_interactions` são classificados como métricas em desenvolvimento pela Meta. Curtidas e interações aqui são orgânicas do post, sem atribuição a anúncios ou vendas. Os dados podem atrasar até 48 horas. [Definições e limitações oficiais](https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media/insights).

As tabelas `instagram_insight_runs`, `instagram_insight_media`, `instagram_insight_snapshots` e `instagram_insight_control` preservam histórico, estado e exclusão mútua. O worker coleta a cada seis horas; erros permitem nova tentativa após cinco minutos. O lease durável é de dois minutos e a janela global de requisições é de 45 segundos, com timeout por requisição de dez segundos. Coletas interrompidas podem ser retomadas por uma nova execução após o lease, mantendo a falha anterior no histórico. Uma resposta parcial não equivale a coleta completa; `lastSync.truncated` informa o limite de paginação.

Legendas passam por redução e remoção de padrões de credenciais, e-mails, telefones e URLs antes de armazenamento/uso editorial. Permalinks são somente links de exibição, limitados ao domínio Instagram, e nunca são baixados.

## Ranking e evidência editorial

Uma observação só entra no ranking se o post tiver pelo menos 48 horas, o snapshot tiver no máximo 24 horas e o alcance informado for pelo menos dez. O score é interações orgânicas divididas pelo alcance do post. Usa `total_interactions` fornecido pela Meta; na ausência, pode somar curtidas, comentários, salvamentos e compartilhamentos **somente quando os quatro valores existem**, identificando o resultado como derivado.

A geração exige pelo menos três posts elegíveis e soma de alcances dos posts de pelo menos cem. São limiares editoriais locais, não requisitos da Meta nem uma garantia estatística. Essa soma não representa pessoas únicas: uma pessoa pode aparecer em vários posts. Posts recentes são mostrados, mas não recebem um título de vencedor. Comparações de valores lifetime entre posts de idades diferentes são observacionais, sem inferência causal ou promessa de conversão.

## IA, catálogo e aprovação

Com `AI_INSTAGRAM_CAMPAIGNS_ENABLED=true`, chave OpenAI e evidência suficiente, o serviço cria uma recomendação em `instagram_campaign_recommendations`. A IA recebe somente material editorial reduzido e métricas da própria conta; não recebe clientes, credenciais ou operações financeiras. A recomendação salva IDs de snapshots/runs e as métricas que fundamentaram a escolha. Não há chamada para executor de WhatsApp, publicação Instagram ou cobrança.

O modo automático escolhe deterministicamente um plano por dia UTC entre `monthly`, `quarterly`, `semiannual` e `annual` **ativos e válidos**. Nome, preço total e duração vêm do catálogo real e são anexados pelo servidor, com snapshot. Antes de persistir, o serviço reconfere nome, preço, duração e disponibilidade; uma alteração invalida a proposta. Sem plano elegível, não inventa uma oferta. No modo manual, o editor pode escolher `planCode` ou solicitar uma sugestão sem oferta.

O worker cria no máximo uma nova sugestão automática por dia. Reservas duráveis e chave de evidência evitam cobrança de IA repetida em polls concorrentes ou reconexões. Uma geração falha fica registrada e não é repetida com a mesma chave de evidência. Todo resultado utilizável tem `status=DRAFT`, `requiresReview=true` e `generatedByAI=true`. `visualBrief` descreve uma arte futura; não afirma que existe imagem pronta. O editor escolhe a imagem e revisa a legenda antes do fluxo normal de prévia, aprovação explícita e agendamento.

## Contrato e validação

`InstagramInsights` exporta `readiness()`, `list({days})`, `sync({automatic,actorId})`, `recommend({goal,planCode,automatic},actorId)` e `processNext()`. `goal` aceita `ACQUISITION` ou `RENEWAL`. `list()` não consulta a Meta. A rota pública do painel não deve aceitar `automatic` do cliente: é uma opção interna do worker.

Testes em `test/instagram-insights.test.js` usam PGlite com as migrations reais e provedores sintéticos. Cobrem isolamento por conta, permissão insuficiente, pausa efetiva, lease/cooldown, paginação sem SSRF, dados ausentes e zeros reais, fallback por campo, dados recentes/antigos, catálogo vigente, IA inválida, idempotência e ausência de alterações em publicações, campanhas e finanças. Testes sintéticos não confirmam token, permissões ou métricas em produção.
