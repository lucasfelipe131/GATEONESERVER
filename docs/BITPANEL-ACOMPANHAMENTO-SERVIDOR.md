# Acompanhamento do BitPanel no servidor

O worker executa uma consulta no início e depois a cada hora quando `BITPANEL_WATCH_ENABLED=true`. Esse acompanhamento usa a sessão protegida do GATE; não depende do navegador ou do computador do proprietário. O modo financeiro do BitPanel pode permanecer desativado.

## Configuração privada

Configure no worker e no painel, sem gravar valores reais no repositório público:

- `BITPANEL_WATCH_ENABLED`: `true` para habilitar o acompanhamento.
- `BITPANEL_WATCH_ADMIN_REPORT_ID`: UUID do report da administração.
- `BITPANEL_WATCH_ADMIN_PROTOCOL`: protocolo numérico desse report.
- `BITPANEL_WATCH_SELLER_REQUEST_ID`: UUID da solicitação ao vendedor.
- `BITPANEL_WATCH_SELLER_PROTOCOL`: protocolo numérico dessa solicitação.
- `BITPANEL_WATCH_SELLER_NAME`: nome exato do destinatário mostrado na conversa.

O leitor constrói somente as rotas conhecidas de report, solicitação e API em `https://bitpanel.vip`. Não aceita URLs arbitrárias nem IDs fornecidos por cliente ou conversa. A sessão existente é carregada pelo runtime criptografado do GATE e permanece dentro do processo. Se estiver ausente ou o provedor pedir login/CAPTCHA, é necessária renovação humana legítima da sessão e importação pelo painel; o login em outro navegador não atualiza o servidor.

## Estados observados

| Estado | Significado |
|---|---|
| `API_DISABLED` | Sessão e alvos conferidos; a API continua desativada |
| `REPLY_RECEIVED` | O provedor marca um dos chamados como respondido; a orientação precisa ser examinada |
| `API_ACCESS_CHANGED_UNVERIFIED` | O marcador de acesso mudou; acesso e documentação ainda precisam de validação |
| `SESSION_REQUIRED` | O servidor não tem uma sessão utilizável ou foi direcionado a login/verificação |
| `UNAVAILABLE` | A consulta não foi concluída ou a estrutura observada não pôde ser validada |

O leitor confere origem, navegação, título, protocolo e marcador do cabeçalho. Não lê o corpo de mensagens, token da API, senha de cliente ou valores de formulários, não salva capturas e não cria nem renova listas. Um chamado que continue marcado como respondido não permite distinguir respostas posteriores pelo conteúdo; o monitor observa estados, não acompanha o texto da conversa.

O estado sanitizado fica em `system_settings.bitpanel_watch_state`, acessível pela área administrativa protegida em Configurações. Cada consulta gera um log JSON `bitpanel_watch.observed` com horário, estado da sessão/API e estado de cada tipo de chamado, além de `changed`. Não registra identificadores reais, protocolos, mensagens ou credenciais. Uma conexão PostgreSQL dedicada mantém a exclusão por advisory lock, sem transação aberta durante a navegação. Falha de armazenamento gera `bitpanel_watch.failed` e não comprova consulta bem-sucedida.

## Retomada na nuvem

A tarefa Railway deve consultar os logs sanitizados do worker, exigir uma observação recente (até 90 minutos) e distinguir API desativada de sessão necessária ou leitor indisponível. Uma consulta de status é leitura; não é prova de que a API ou o cadastro financeiro estejam prontos. Uma primeira execução de teste deve ocorrer antes de habilitar o agendamento da tarefa de nuvem.

Quando houver resposta ou mudança do marcador de API, obter o acesso e a documentação reais por um caminho suportado no servidor. O adaptador financeiro ainda precisa do contrato oficial de autenticação/IPs, identificação e proprietário das listas, prévia de custo/saldo, semântica de vencimento e consulta do resultado. Manter pagamento conciliado, execução exclusiva, conferência imediatamente anterior ao envio e verificação do resultado. Não ativar operações a partir de um texto de resposta ou de um marcador visual isolado.

Antes de iniciar implementação prolongada, a tarefa deve verificar outros runs e pausar novos disparos para impedir trabalho concorrente. Pausar o acompanhamento ao concluir implementação, testes, publicação e ativação com evidências, ou por cancelamento do proprietário. Autenticação humana, confirmação obrigatória ou novas condições comerciais devem ser apresentadas como impedimentos concretos.
