# Gate One Pro Server — Railway

Projeto de produção para centralizar na Railway:

- painel administrativo responsivo;
- central de atendimentos recentes, problemas abertos e pedidos de suporte humano;
- gráficos de receita, cobranças e vencimentos;
- clientes e assinaturas;
- planos Mensal (R$ 30), Trimestral (R$ 85), Semestral (R$ 150) e Anual (R$ 270);
- configuração protegida de Mercado Pago, WhatsApp Cloud API e BitPanel diretamente no administrador;
- sincronização de clientes do BitPanel por ID, login, proprietário, status e vencimento;
- renovação automática restrita aos clientes do proprietário Gate One Pro Server;
- detecção de vencimentos D−3, D0, D+2 e D+5;
- fila de aprovação de cobranças;
- Pix pelo Mercado Pago;
- atendimento principal pelo WhatsApp QR, com Cloud API opcional;
- captação de leads;
- área do cliente e pontos Gate Club;
- fila de renovação no BitPanel por Playwright;
- assistente OpenAI no painel e atendimento orientativo no WhatsApp;
- memória de atendimento por cliente, com histórico e problemas recorrentes;
- conversa natural: o menu só aparece quando solicitado e o bot faz no máximo uma pergunta necessária por vez;
- atualização diária das novidades de um canal público do Telegram;
- auditoria, idempotência e pausa global.

O sistema nasce travado em modo seguro:

```text
GLOBAL_PAUSE=true
PAYMENT_MODE=simulation
WHATSAPP_MODE=simulation
BITPANEL_MODE=disabled
RENEWAL_REQUIRES_APPROVAL=true
```

Nenhuma cobrança, mensagem ou renovação real deve ser liberada antes do piloto.

## Arquitetura na Railway

Use um único projeto Railway com quatro serviços:

| Serviço | Origem | Comando | Função |
|---|---|---|---|
| `web` | Este repositório | `npm start` | Painel, API, página de vendas e webhooks |
| `worker` | Este mesmo repositório | `npm run worker` | Filas, rotina diária, WhatsApp e Playwright |
| `Postgres` | Railway Database | Automático | Dados, estados e auditoria |
| `Redis` | Railway Database | Automático | Filas de mensagens e renovações |

O `Dockerfile` usa a imagem oficial do Playwright com Chromium, permitindo que o
worker rode no ambiente Railway. A Railway permite usar o mesmo monorepo em mais
de um serviço, cada um com seu próprio comando de início:
[monorepos](https://docs.railway.com/deployments/monorepo) e
[Playwright na Railway](https://docs.railway.com/guides/playwright).

## Implantação rápida

### 1. Enviar o código para um repositório privado

Crie um repositório privado, por exemplo `gate-one-pro-railway`, e envie todo o
conteúdo desta pasta. Não envie um arquivo `.env`.

### 2. Criar o projeto e os bancos

Na Railway:

1. Crie um projeto vazio.
2. Adicione um banco PostgreSQL.
3. Adicione um banco Redis.
4. Adicione um serviço a partir do repositório e chame-o `web`.
5. Adicione o mesmo repositório novamente e chame o segundo serviço de `worker`.
6. Em `worker`, defina o Start Command como `npm run worker`.
7. Gere um domínio público apenas para `web`.

Consulte também a documentação oficial da Railway para
[PostgreSQL](https://docs.railway.com/databases/postgresql) e
[Redis](https://docs.railway.com/databases/redis).

### 3. Configurar as variáveis

Copie as chaves de `.env.example` para os serviços `web` e `worker`.

As referências aos bancos devem apontar para o nome real dos serviços:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
DATABASE_SSL=false
REDIS_URL=${{Redis.REDIS_URL}}
```

Configure primeiro:

```text
PUBLIC_BASE_URL=https://dominio-gerado.up.railway.app
PUBLIC_WHATSAPP_NUMBER=55DDDNÚMERO
COOKIE_SECRET=uma-chave-aleatoria-longa
ADMIN_NAME=Lucas
ADMIN_EMAIL=seu-email
ADMIN_PASSWORD=uma-senha-forte
GLOBAL_PAUSE=true
```

As variáveis do Mercado Pago, Meta e BitPanel podem ficar vazias na primeira
implantação. Os segredos devem existir somente nas Variables da Railway.

Para as novidades do chatbot, configure no serviço `worker`:

```text
TELEGRAM_SYNC_ENABLED=true
TELEGRAM_CONTENT_URL=https://bit.ly/telebit2
```

O worker segue o redirecionamento e consulta a visualização pública do canal
uma vez ao dia, às 08h30 no fuso configurado. Canais privados não podem ser
lidos por essa rotina; nesse caso use o endereço público `https://t.me/canal`.

### 4. Conferir a primeira implantação

Abra:

```text
https://seu-dominio/health
```

O resultado esperado é:

```json
{
  "ok": true,
  "database": "ok",
  "redis": "PONG",
  "service": "web"
}
```

Depois acesse o domínio principal, entre com `ADMIN_EMAIL` e `ADMIN_PASSWORD` e
mantenha a pausa global ativada.

## Primeiro piloto

1. Importe `clientes.json` pelo menu **Clientes**.
2. Verifique nomes, WhatsApps, planos, vencimentos e IDs do BitPanel.
3. Clique em **Verificar vencimentos**.
4. Compare durante sete dias as cobranças preparadas com sua operação real.
5. Teste com 5 a 10 clientes autorizados.
6. Ative o Mercado Pago.
7. Ative o WhatsApp.
8. Mapeie e simule o BitPanel.
9. Só então avalie retirar a pausa global.

O formato aceito na importação é:

```json
[
  {
    "name": "Nome do cliente",
    "whatsapp": "5555999999999",
    "plan": "monthly",
    "expiresOn": "2026-08-25",
    "bitpanelListId": "3353378",
    "bitpanelReference": "usuario-no-painel",
    "status": "active",
    "consentContact": true
  }
]
```

`plan` aceita `monthly`, `quarterly`, `semiannual`, `annual` ou os nomes
`mensal`, `trimestral`, `semestral` e `anual`.

No painel, a ação **Cobrar** da tabela de clientes permite escolher qualquer
um desses ciclos e criar ou reaproveitar um Checkout Pro do Mercado Pago. O
link pode ser copiado, aberto ou enviado pelo WhatsApp. O plano só é aplicado
à assinatura depois que o webhook confirmar o pagamento como aprovado.

## Mercado Pago

Crie uma aplicação no Mercado Pago e configure:

```text
PAYMENT_MODE=live
MERCADOPAGO_ACCESS_TOKEN=...
MERCADOPAGO_WEBHOOK_SECRET=...
MERCADOPAGO_NOTIFICATION_URL=https://seu-dominio/webhooks/mercadopago
MERCADOPAGO_PAYER_EMAIL=seu-email-de-cobrancas
```

O sistema:

1. cria o Pix com chave de idempotência;
2. valida a assinatura do webhook;
3. consulta o pagamento diretamente no Mercado Pago;
4. marca a cobrança como paga uma única vez;
5. abre a renovação para aprovação.

## WhatsApp Cloud API

Configure uma conta oficial da WhatsApp Business Platform e os webhooks:

```text
Callback URL: https://seu-dominio/webhooks/whatsapp
Verify token: o mesmo valor de WHATSAPP_VERIFY_TOKEN
```

Depois preencha:

```text
WHATSAPP_MODE=live
WHATSAPP_PHONE_NUMBER_ID=...
WHATSAPP_ACCESS_TOKEN=...
WHATSAPP_VERIFY_TOKEN=...
META_APP_SECRET=...
```

Cadastre e aprove na Meta os sete templates indicados em `.env.example`. O
WhatsApp Cloud API usa Graph API para envio e webhooks para eventos:
[plataforma](https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform),
[webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview)
e [templates](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).

Mensagens em massa para pessoas sem consentimento não fazem parte deste projeto.
O fluxo automático atende quem iniciou conversa, pediu atendimento ou aceitou
receber lembretes.

## BitPanel

O BitPanel disponibiliza uma **API Revendedor**, sujeita à elegibilidade da
conta. A integração existente usa Playwright e cobre o layout legado `/list`:

- busca de uma lista por usuário;
- leitura do ID e da validade;
- renovação de 1 a 12 meses;
- criação de uma nova lista;
- seleção do pacote de TV, plano e conexões;
- captura do usuário e da senha gerada automaticamente;
- verificação da validade depois da operação;
- evidência em imagem e revisão manual quando houver falha.

A interface atual `/lines` ainda não fornece ao adaptador um vínculo verificado
de ID e proprietário. Ela permanece bloqueada para operações financeiras. Na
conferência de 23/12/2026, a conta também não atendia aos requisitos da API.
Veja as observações e os pré-requisitos de ativação em
[BITPANEL-NOVA-INTERFACE.md](docs/BITPANEL-NOVA-INTERFACE.md).

Configure somente no serviço `worker`:

```text
BITPANEL_USERNAME=seu-email
BITPANEL_PASSWORD=salve-apenas-na-railway
BITPANEL_PLAN_LABEL=30, R$ 30,00
BITPANEL_TV_PACKAGE=Full HD + H265 + HD + SD + VOD + Adulto
BITPANEL_DEFAULT_CONNECTIONS=1
BITPANEL_HEADLESS=true
```

Se o BitPanel solicitar CAPTCHA, não tente automatizá-lo. Em um computador
confiável, com Node.js e o projeto instalados, execute:

```bash
npx playwright install chromium
npm run bitpanel:auth
```

Faça o login e resolva o CAPTCHA na janela aberta. O helper confere a tela de
listas e salva automaticamente o arquivo privado `bitpanel-session.json`.
Use `npm run bitpanel:auth -- --keep-open` para manter a janela aberta após a
captura. Importe o arquivo em **Configurações → BitPanel → Sessão autenticada**.
Ele contém credenciais de sessão e é criptografado ao ser salvo no GATE; seu
conteúdo não aparece no painel ou nos logs. Não envie esse arquivo por
WhatsApp ou e-mail. O login em outro navegador não atualiza o servidor. Quando a
sessão expirar, gere e importe outra — o sistema pausa com uma mensagem clara,
sem tentar contornar a verificação humana. A captura da sessão `/lines` não
valida o adaptador financeiro nem ativa cadastros e renovações.

Mantenha `BITPANEL_MODE=simulation` e
`RENEWAL_REQUIRES_APPROVAL=true` no primeiro piloto. Clientes novos são
identificados pelo estágio `new_sale` ou pela ausência de ID de lista. O robô
gera um usuário estável, verifica se ele já existe para impedir duplicidade,
cria a lista e grava o ID no Gate One Pro. A senha gerada não é incluída na
auditoria nem no conteúdo dos logs.

Para configurar os modos reais após o piloto:

```text
PAYMENT_MODE=live
SALES_MODE=automatic
BITPANEL_MODE=live
RENEWAL_REQUIRES_APPROVAL=true
GLOBAL_PAUSE=false
```

A renovação automática exige a política validada do procedimento `scripts/customer-hub-activate.js`; manter a aprovação global ativa não impede os casos elegíveis dessa política.

O worker só executa depois do pagamento confirmado pelo
Mercado Pago e somente para listas do proprietário `Gate One Pro Server`.
Antes de clicar novamente no BitPanel, o worker confere se a validade já foi
alterada, protegendo contra renovação duplicada em uma repetição de job.
Tarefas pagas que tenham ficado sem fila por uma oscilação temporária são
recuperadas automaticamente a cada cinco minutos. No WhatsApp QR, os avisos de
vencimento usam um link seguro do Checkout e a confirmação final volta pelo
mesmo número conectado.

## Campanhas de WhatsApp

O painel inclui a seção **Campanhas** para administradores. Crie um rascunho com
o nome de um template de marketing, idioma, segmento e parâmetros de corpo. A
variável `{{nome}}` usa o nome do cliente. Gere a prévia para conferir o público,
os motivos de exclusão e as amostras antes de aprovar o agendamento.

O consentimento de marketing é registrado separadamente, com origem e evidência,
e vinculado ao telefone autorizado. A autorização para cobranças não concede
marketing. A retirada de consentimento, o bloqueio geral e a troca de telefone
são conferidos novamente antes de cada tentativa de envio.
Pedir saída ou trocar o telefone revoga a autorização de marketing de forma
durável. Voltar a conversar ou restaurar o telefone anterior não a concede
novamente; é necessário registrar um novo consentimento explícito.
Telefones presentes em mais de um cadastro, mesmo com ou sem o prefixo `+`, ficam
fora do público até que a duplicidade seja resolvida. Essa condição também é
conferida antes do envio de uma campanha já aprovada.

O despacho fica **desabilitado por padrão**. Para uma publicação autorizada, a
migration aditiva `0010_whatsapp_campaigns.sql` precisa estar aplicada e o serviço
web e o worker precisam usar as mesmas configurações protegidas:

```text
WHATSAPP_CAMPAIGNS_ENABLED=true
WHATSAPP_MODE=live
WHATSAPP_BUSINESS_ACCOUNT_ID=<ID da conta WhatsApp Business>
WHATSAPP_PHONE_NUMBER_ID=<ID do número comercial>
WHATSAPP_ACCESS_TOKEN=<token protegido com permissões de templates e mensagens>
```

A chave de ativação não é modificável pelo público nem pela IA. A pausa global
continua bloqueando envios. Aprovar uma campanha exige confirmação da senha do
administrador e uma prévia atual. A integração consulta a Meta para validar o
template aprovado na categoria MARKETING; campanhas não usam o transporte QR.
O número remetente precisa pertencer à mesma conta comercial usada para conferir
o modelo. Esse vínculo é consultado na Meta na prévia, na aprovação e antes do
envio, evitando usar um modelo homônimo de outra conta.

A fila própria no PostgreSQL preserva as mensagens de atendimento e cobrança.
Tentativas com resultado incerto ficam em revisão e não são reenviadas
automaticamente. O retorno de um ID da Meta indica aceitação do envio, não
comprova entrega ou leitura no aparelho.
Todas as campanhas que permanecem na fila ficam visíveis para acompanhamento e
cancelamento, junto ao histórico recente de rascunhos e campanhas encerradas.

Use somente clientes fictícios e transporte simulado nos testes locais. Uma
publicação e o primeiro envio real exigem conferir o ambiente, os destinatários,
o consentimento e o conteúdo aprovado. Este módulo não habilita renovações ou
altera as regras de confirmação de pagamento do Mercado Pago/BitPanel.

## Configuração do assistente de IA

Em **Configurações → OpenAI**, salve a chave da API e o modelo. Depois ative
separadamente:

- IA dentro do painel, para análise de indicadores e filas;
- IA no WhatsApp, para dúvidas de planos, vencimento e suporte inicial.

A integração usa a Responses API e envia apenas o contexto necessário. O
assistente não recebe credenciais e não possui ferramenta para aprovar
pagamento, alterar preço, enviar cobrança ou executar renovação. Solicitações
por atendimento humano são encaminhadas ao WhatsApp `+55 55 99611-1943`.

## Scripts

```bash
npm start          # serviço web
npm run worker     # worker de filas e agendamentos
npm run migrate    # aplica o schema
npm run seed       # cria planos, configurações e administrador
npm test           # testes de regras e segurança
npm run check      # valida sintaxe
```

## Segurança operacional

- Nunca grave tokens ou senhas no GitHub.
- Use um número oficial exclusivo para o Gate One Pro.
- Mantenha `RENEWAL_REQUIRES_APPROVAL=true` no piloto.
- Use a pausa global em qualquer comportamento inesperado.
- Cada estágio de cobrança possui chave idempotente.
- Cada pagamento cria no máximo uma renovação.
- A renovação automática exige pagamento confirmado e proprietário elegível.
- A IA é somente orientativa e não executa ações financeiras ou no BitPanel.
- Telefones aparecem mascarados no painel.
- Falhas do BitPanel vão para revisão manual.
- O serviço ofertado e anunciado deve respeitar os direitos e licenças aplicáveis.

## Agentes de captação e Instagram

O painel inclui **Agentes**, com funil e prontidão por capacidade, e **Instagram**, com sugestões de legenda, prévia, aprovação e calendário de imagens JPEG no feed. O atendimento usa um runner comum entre Core/QR e a nova esteira Cloud, com recibos duráveis, janela de resposta e prioridade de saída e atendimento humano.

Consulte [configuração, jornada e validação dos agentes](docs/AI-GROWTH-INSTAGRAM.md). Os recursos novos iniciam desativados e a integração exige as migrations 0011 e 0012. Credenciais da Meta/OpenAI e conta profissional continuam necessárias para a operação real.
