# BitPanel: interface atual e condições de ativação

Conferência humana assistida em 23/12/2026, pela sessão que o proprietário abriu no navegador. Este documento registra observações da interface; não é uma prova de ativação e não contém credenciais ou dados de clientes.

## API oficial

O menu **API Revendedor** leva a `https://bitpanel.vip/api-access`. A própria página informa integração por token e restrição aos IPs autorizados. Na conta conferida, o acesso estava **Desativado** e apresentava estes requisitos definidos pela administração:

| Requisito | Mínimo | Situação observada |
|---|---:|---:|
| Créditos | 40 | 16 |
| Listas ativas | 75 | 44 |
| Tempo da conta | 365 dias | 2.610 dias |

Listas ativas e tempo de conta continuam sendo conferidos depois da ativação; o saldo é conferido na ativação. Não foi ativada a API nem comprado crédito. Se o fornecedor liberar acesso para esta conta, usar a documentação oficial fornecida por ele e uma saída de rede compatível com a lista de IPs antes de configurar a produção. Não gerar cadastros artificiais para atingir o limite.

## Interface de listas

A navegação autenticada atual usa `/dashboard`, `/lines` e `/finance`. A tabela de `/lines` tem os cabeçalhos: coluna inicial sem texto, Estado, Usuário, Senha, País, Telas, Erros, Status, Validade, Criação e Ações. A pesquisa usa o placeholder **Pesquisar...**.

Esta tabela não expôs ID da lista nem proprietário. O clique no usuário abriu um diálogo na mesma URL, com título **Detalhes da lista [usuário]**, pacote, telas, vencimento e dados de acesso/contato. Não foram encontrados ali ID e proprietário verificáveis. Não usar posição de coluna do adaptador legado nem atribuir esses valores a partir do nome da conta.

O diálogo de renovação mostrou **Renovar #[usuário]**, os campos Validade, Quantidade de Telas e Plano e uma seção Detalhes. O controle nativo `periodInMonths` oferece 1 a 12; `planId` usa UUIDs. A prévia conferida para 1 mês e 1 tela no plano **30 - R$ 30,00** mostrou 1 crédito, unidade R$ 30,00 e total R$ 30,00. Isso é uma única observação, não uma regra de conversão entre meses e créditos. Nenhuma renovação foi submetida.

O primeiro passo de **Nova Lista** mostrou Usuário, Pacote de TV, Plano, País, Quantidade de Telas e Validade, seguido por **Continuar**. O provedor informa geração automática da senha. Não foi enviado um cadastro nem inspecionado seu passo final.

## Sessão do servidor e provas

O login no navegador assistido não altera a sessão criptografada do GATE. O fluxo existente usa `scripts/bitpanel-auth.js` em um navegador próprio para autenticação humana, salva um arquivo privado e o importa na área protegida de Configurações do GATE. Não transportar cookies de uma sessão de navegador por um caminho alternativo.

Renovar essa sessão não resolve a incompatibilidade do adaptador: o código financeiro legado usa `/list`, ID numérico e proprietário observável. O runner de ativação também precisa de fontes compatíveis com a interface atual, prévias dos quatro planos, saldo e prova de vínculo. A falta de ID/proprietário não permite uma prova segura a partir desta tabela.

Antes de ativar o cadastro automático, ligar sua política independente ao claim exclusivo, à verificação imediatamente anterior ao envio e à conferência do resultado. Exigir pagamento real reconciliado, reserva única, plano e valor atuais, prévia real de custo/saldo e identidade/proprietário verificados. O módulo de política isolado não ativa esse fluxo. Não fabricar `approved_at` nem marcar o proprietário como GATE por suposição.

**Situação desta conferência:** navegação humana autenticada disponível; API oficial indisponível para a conta; execução automática de cadastro e renovação ainda bloqueada. A venda com checkout no WhatsApp e a confirmação de pagamento devem continuar distintas da liberação de acesso no provedor.
