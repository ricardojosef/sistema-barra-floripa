# E-mails automáticos sem o plano Blaze (Cloudflare Workers + Brevo)

[← voltar ao GUIA](GUIA.md) · versão com Firebase Blaze: [NOTIFICACOES.md](NOTIFICACOES.md)

Na versão original, os e-mails saíam de **gatilhos do banco** (Cloud
Functions), que só existem no plano Blaze. Esta versão usa o **mesmo Worker do
Cloudflare** dos pagamentos ([PAGAMENTOS3.md](PAGAMENTOS3.md)) e manda os
e-mails pela **API do Brevo**. Tudo no plano gratuito, sem cartão de crédito.

**O site não muda nada.** Ele continua só gravando no banco. Nenhum e-mail sai
do navegador, então ninguém consegue disparar e-mail pelo site.

## Como funciona

```
Site grava no Firestore (aula marcada, compra paga, mensagem…)
        │
        ▼   a cada 2 minutos (Cron Trigger do Cloudflare)
Worker consulta o que mudou nos últimos 20 min
  → monta o e-mail (mesmos textos e visual de antes)
  → envia pela API do Brevo
  → registra em emails/{id} (status, destinatário, erro)
```

**E-mails do aluno** (sempre vão para ele):

| Evento | Aluno recebe |
|---|---|
| Conta de aluno criada | Boas-vindas |
| Créditos de compra ou ajuste manual | Pagamento confirmado / créditos adicionados |
| Aula agendada | Aula confirmada |
| Aula cancelada | Aula cancelada |
| Mensagem da equipe (inclui aviso "sem aulas" e resposta de justificativa) | A mensagem |

**Avisos para a escola**: você escolhe quem recebe cada um em **Admin →
Notificações** (veja [Avisos para a escola](#avisos-para-a-escola-admin--notificações)):

| Evento | Pode ir para | Padrão |
|---|---|---|
| Nova venda (pagamento confirmado) | Administradores, e-mails extras | Administradores + extras |
| Novo aluno cadastrado | Administradores, e-mails extras | Administradores |
| Aula agendada | Professor da aula, administradores, e-mails extras | Professor |
| Aluno cancelou a aula | Professor da aula, administradores, e-mails extras | Professor + administradores |
| Aula paga que não foi agendada (turma lotou) | Administradores, e-mails extras | Administradores + extras |
| Justificativa de falta enviada | Administradores, e-mails extras | Administradores |
| Professor trocado pelo admin | Professor novo e antigo (sempre) | — |

**Diferenças em relação à versão Blaze:**
- **Atraso de até ~2 minutos.** O e-mail sai na próxima volta, não no mesmo segundo.
- **E-mail em dobro não acontece.** O Worker lembra o que já tratou
  (`emailsControle/estado`), e cada envio cria `emails/{id}` só se ainda não
  existir.
- **Fila por volta.** Cada volta envia no máximo 40 e-mails (limite de CPU do
  plano grátis). Um dia de tempestade com muitas turmas canceladas é
  distribuído pelas voltas seguintes, a cada 2 minutos.
- **Relógio errado no celular.** O Worker procura o que foi gravado nos últimos
  20 minutos. Se o relógio do celular do aluno estiver mais de 20 minutos
  errado, o e-mail daquela ação pode não sair. É raro, porque os celulares
  acertam a hora sozinhos.

## Antes de começar

Faça primeiro os **passos 2 a 4 de [PAGAMENTOS3.md](PAGAMENTOS3.md)**:
- regras do Firestore;
- chave da conta de serviço do Firebase;
- Worker publicado e segredo `FIREBASE_SERVICE_ACCOUNT` cadastrado.

Os e-mails usam o mesmo Worker e a mesma chave. Se quiser só os e-mails, sem
pagamentos, os passos são os mesmos: basta não cadastrar os segredos do
Mercado Pago.

---

## Passo a passo

### 1. Brevo: conta e remetente

1. Crie a conta grátis em [brevo.com](https://www.brevo.com). O plano gratuito permite
   **300 e-mails por dia**, sem prazo para acabar.
2. **Verifique o domínio** (recomendado, para não cair no spam):
   1. Vá em **Configurações → Remetentes, domínios e IPs → Domínios → Adicionar
      domínio** e informe `barrafloripasurfschool.com.br`.
   2. O Brevo mostra alguns registros **DNS** (DKIM, DMARC e um código de
      verificação). Cadastre-os onde o domínio é administrado, por exemplo
      o Registro.br ou a empresa onde ele foi comprado.
   3. Volte ao Brevo e clique em **Verificar**. O DNS pode levar algumas horas
      para atualizar.
3. Em **Remetentes**, adicione `contato@barrafloripasurfschool.com.br` (ou o
   e-mail que vai aparecer como remetente) e confirme pelo link que chega
   nessa caixa.

> Sem domínio verificado, o Brevo até envia, mas boa parte dos e-mails vai para
> o spam ou é recusada pelo Gmail.

### 2. Brevo: chave de API

1. Vá em **Configurações → SMTP e API → aba Chaves de API → Gerar nova chave de API**.
   Dê um nome, ex.: `cloudflare-worker`.
2. Copie a chave, que começa com `xkeysib-`. Ela só aparece **uma vez**.
   > Não confunda com a **chave SMTP** (`xsmtpsib-…`) da outra aba. O Worker
   > usa a **chave de API**.
3. ⚠️ **Libere qualquer IP.** Vá em **Configurações → Segurança → IPs autorizados**
   e **desative o bloqueio de IPs desconhecidos**. O Cloudflare usa
   muitos IPs diferentes; se o bloqueio estiver ligado, o Brevo recusa os envios
   (`401 … unrecognised IP address`).

### 3. Cloudflare: chave e remetente

Dentro de `servidor-cloudflare`:

```bash
npx wrangler secret put BREVO_API_KEY      # cole a chave xkeysib-… e tecle Enter
```

Em `servidor-cloudflare/wrangler.toml`, confira o bloco `[vars]`:

```toml
SITE_URL = "https://barrafloripasurfschool.com.br"
EMAIL_REMETENTE = "Barra Floripa Surf School <contato@barrafloripasurfschool.com.br>"
EMAIL_RESPOSTA = "contato@barrafloripasurfschool.com.br"
```

- `EMAIL_REMETENTE` precisa ser o mesmo remetente **verificado** no Brevo.
- `EMAIL_RESPOSTA` é para onde vão as respostas dos alunos.

Publique, para ligar a tarefa de 2 em 2 minutos:

```bash
npx wrangler deploy
```

No fim, o terminal deve mostrar `schedule: */2 * * * *`.

### 4. Testar

1. Numa janela anônima, crie uma conta de aluno de teste com um e-mail seu.
2. Em até 2 minutos, o e-mail de **boas-vindas** chega (veja também o spam).
3. Confira no Firestore:
   - na coleção `emails`, um documento com `status: 'enviado'`;
   - o documento `emailsControle/estado` foi criado, com o campo `ultimaVolta`.
4. Para acompanhar ao vivo: `npx wrangler tail`. A cada volta com novidade aparece
   `[emails] {"eventos":…,"novos":…,"enviados":…}`.
5. Teste também: marcar uma aula (aluno + professor recebem) e cancelar (aluno recebe).

> No painel do Cloudflare (**Workers & Pages** → `barra-floripa-servidor`),
> **Settings → Trigger Events** mostra o agendamento ativo, e **Logs** mostra
> cada execução, inclusive as que não tiveram novidade.

---

## Avisos para a escola (Admin → Notificações)

Além dos e-mails do aluno, a escola pode receber um aviso a cada venda,
cadastro, aula marcada, cancelamento etc. Quem recebe cada aviso é escolhido
no painel, sem mexer em código:

1. Entre como administrador → **Administração** → aba **Notificações**.
2. Em cada acontecimento, marque quem deve receber:
   - **Professor da aula**: o professor que a escola escolheu para aquela aula (só em "Aula agendada" e "Aluno cancelou a aula").
   - **Administradores**: todos os usuários com papel de administrador e ativos (a lista aparece logo abaixo da tabela).
   - **E-mails extras**: os endereços do campo **E-mails extras**, como a recepção ou o dono. Separe por vírgula.
3. Clique em **Salvar notificações**. Vale a partir da próxima volta, em até 2 minutos.

**Detalhes:**
- Ninguém recebe o mesmo aviso duas vezes. Um professor que também é admin, ou
  um admin que também está nos extras, recebe um único e-mail por acontecimento.
- "Aluno cancelou a aula" só avisa quando **o próprio aluno** cancela. Cancelamentos
  feitos pela equipe não geram aviso, porque a equipe já sabe.
- "Aula paga que não foi agendada": o aluno pagou, mas a turma lotou antes da
  confirmação. Os créditos ficam na conta dele, e é bom a escola entrar em
  contato para remarcar.
- Os e-mails extras ficam numa área do banco que só administradores leem
  (`configPrivada/notificacoes`), e não no `config/app`, que é público.
- Os textos desses avisos estão em `servidor-cloudflare/src/modelos-email.js`,
  nas funções que começam com `escola…`.

### Para ligar (uma vez)

São três publicações, nesta ordem:

```bash
# 1. Regras do banco (libera a área privada usada pela aba Notificações)
firebase deploy --only firestore:rules

# 2. Servidor (os avisos novos)
cd servidor-cloudflare
npx wrangler deploy
cd ..

# 3. Site (a aba Notificações no Admin): commit + push normalmente
git push
```

Sem o passo 1, a aba aparece, mas dá erro ao salvar. Sem o passo 2, a
escolha fica salva, mas os avisos novos não saem.

---

## Quando algo der errado

| Sintoma / mensagem | Causa provável | Solução |
|---|---|---|
| Nenhum e-mail e log `BREVO_API_KEY não configurada` | Faltou o segredo | `npx wrangler secret put BREVO_API_KEY` |
| `emails/{id}` com `status: 'erro'` e `Brevo 401 … unrecognised IP` | Bloqueio de IP do Brevo ligado | Desative em Segurança → IPs autorizados (passo 2) |
| `Brevo 401` / `Key not found` | Chave errada, ou chave SMTP no lugar da de API | Gere uma **chave de API** e cadastre de novo |
| `Brevo 400 … sender` | `EMAIL_REMETENTE` não verificado no Brevo | Verifique o remetente ou corrija o `wrangler.toml` e rode `deploy` |
| `status: 'enviado'`, mas o e-mail não chega | Caiu no spam ou o domínio não está verificado | Verifique o domínio (DKIM/DMARC) no Brevo |
| Nada acontece e não há log | O cron não foi publicado | `npx wrangler deploy` e confira `schedule: */2 * * * *` |
| `Google OAuth` / `Firestore 403` no log | Problema na chave do Firebase | Veja a tabela de [PAGAMENTOS3.md](PAGAMENTOS3.md#quando-algo-der-errado) |
| "Não foi possível salvar as notificações" no Admin | Regras do banco antigas | `firebase deploy --only firestore:rules` |
| A escola não recebe um aviso | Coluna desmarcada em Admin → Notificações, admin inativo ou sem e-mail, ou servidor antigo | Confira a aba e rode `npx wrangler deploy` |
| Log com `adiados` > 0 | Mais de 40 e-mails pendentes | Normal: saem nas próximas voltas |
| `Exceeded CPU time limit` em todas as voltas | Muitos eventos de uma vez para o plano grátis | Diminua `MAX_ENVIOS` em `src/emails.js` (ex.: 20) e rode `deploy` |
| Brevo avisa limite diário | Mais de 300 e-mails no dia | Os que falharem ficam com `status: 'erro'`; considere um plano pago do Brevo |

Cada envio fica registrado na coleção `emails` (visível só ao admin), com
`tipo`, `para`, `assunto`, `status` e `erro`.

## Custos e limites (tudo no plano gratuito)

| Serviço | Limite grátis | Uso estimado |
|---|---|---|
| Cloudflare Workers | 100 mil execuções/dia, 5 crons por conta | 720 voltas/dia + os pagamentos |
| Firestore (Spark) | 50 mil leituras/dia, 20 mil gravações/dia | ~6 a 15 mil leituras/dia, somando as voltas e os eventos |
| Brevo | 300 e-mails/dia | 20 a 60 num dia normal; ~20 extras numa tempestade |

O que mais consome leituras é a volta a cada 2 minutos: 7 consultas pequenas,
mesmo sem novidade. Se um dia o Firestore chegar perto do limite (Console do
Firebase → Uso), espace as voltas em `wrangler.toml`. Exemplo:
`crons = ["*/5 * * * *"]` (5 em 5 minutos) reduz as leituras para menos da metade.

## Ajustes e manutenção

- **Mudar o texto ou o visual de um e-mail:** edite
  `servidor-cloudflare/src/modelos-email.js` e rode `npx wrangler deploy`.
  O arquivo é uma cópia de `functions/modelos-email.js`: se mudar um, mude o outro,
  para o caso de um dia voltar ao Blaze.
- **Mudar o intervalo:** `[triggers] crons` no `wrangler.toml`.
- **Mudar a janela de busca ou o limite por volta:** `JANELA_MIN` e `MAX_ENVIOS`
  no começo de `src/emails.js`. Se aumentar o intervalo do cron, mantenha a
  janela **pelo menos 4 vezes maior** que ele (ex.: cron de 5 min → janela de 20 min ou mais).
- **Desligar os e-mails sem mexer nos pagamentos:**
  `npx wrangler secret delete BREVO_API_KEY`. Para religar, cadastre a chave de novo.
- **Trocar o Brevo por outro serviço** (Resend, Mailgun etc.): só a função
  `enviarPeloBrevo` em `src/emails.js` muda.

## E o WhatsApp?

O guia do WhatsApp oficial (Cloud API da Meta), com custos e cuidados, continua
em [NOTIFICACOES.md](NOTIFICACOES.md#guia--ligar-o-whatsapp-oficial-cloud-api).
O código dele (`functions/whatsapp.js`) ainda é da versão Firebase. Se a escola
decidir usar, dá para adaptá-lo a este Worker do mesmo jeito que os e-mails.
