# Pagamentos em produção no Cloudflare Workers (sem o plano Blaze) — recomendado

[← voltar ao GUIA](GUIA.md) · outras versões: [Firebase Blaze](PAGAMENTOS.md) · [Vercel](PAGAMENTOS2.md)

Este guia coloca o **servidor de pagamentos** no **Cloudflare Workers**, na
pasta `servidor-cloudflare/`. O Firebase continua no plano **gratuito (Spark)**,
com login, banco de dados e regras.

**Por que o Cloudflare:** o plano gratuito **permite uso comercial** (a Vercel
grátis não permite) e **não pede cartão de crédito** (o Blaze pede). O mesmo
servidor também manda os **e-mails automáticos**; para ligá-los, depois deste
guia siga [NOTIFICACOES2.md](NOTIFICACOES2.md).

```
Site (GitHub Pages)  ──►  Worker no Cloudflare  ──►  Mercado Pago / Brevo (e-mail)
        │                        │
        └──── Firebase (plano gratuito: login + Firestore) ◄──┘
```

| Plano gratuito do Workers | Limite | Uso esperado da escola |
|---|---|---|
| Requisições | 100 mil por dia | algumas centenas |
| Tempo de CPU | 10 ms por requisição | ~2 a 5 ms (o resto é espera de rede, que não conta) |
| Tarefas agendadas (cron) | 5 por conta | 1 (e-mails) |

## Como funciona

```
Aluno escolhe aulas/plano/cupom → site cria compras/{id} com status 'pendente'
  → POST {backendUrl}/mercadopago/preference   (token de login do Firebase no cabeçalho)
       Worker confere o login, recalcula preço + cupom a partir de `pacotes`/`cupons`
       cria a preferência (Checkout Pro) e devolve o link de pagamento
  → aluno paga no Mercado Pago (PIX, cartão até 12x, boleto, saldo MP)
  → volta para checkout.html?compra={id}  (tela "Confirmando seu pagamento…")
  → Mercado Pago avisa {backendUrl}/mercadopago/webhook
       Worker confere a assinatura e busca o pagamento na API
       approved  → compra 'pago' + creditos/compra_{id} + uso do cupom
       rejected  → compra 'recusado'
  → a tela vê 'pago', agenda as aulas escolhidas e mostra o sucesso
```

As regras de negócio são as mesmas da versão Firebase:
- só o servidor marca uma compra como paga;
- o preço é sempre recalculado no servidor;
- um cupom de 100% passa por `/compra/gratuita`;
- um aviso repetido do Mercado Pago não dobra os créditos.

O Cloudflare não roda o `firebase-admin`. Por isso, este servidor fala com o
Google diretamente:
- confere o token de login do aluno com as chaves públicas do Firebase;
- lê e grava no Firestore pela API REST, com transações.

Tudo isso foi testado com simulações (26 cenários), mas o primeiro teste real é
o passo 7.

## O que é secreto (e onde fica)

| Item | O que é | Onde fica |
|---|---|---|
| Access Token do Mercado Pago | senha da conta MP | **só** no Cloudflare (`MP_ACCESS_TOKEN`) |
| Assinatura secreta do webhook | prova que o aviso veio do MP | **só** no Cloudflare (`MP_WEBHOOK_SECRET`) |
| Chave da conta de serviço do Firebase | arquivo `.json` que dá acesso total ao banco | **só** no Cloudflare (`FIREBASE_SERVICE_ACCOUNT`) |
| Public Key do Mercado Pago | pública | já está em `js/config.js` |

Nenhum desses três segredos vai para o código, o git, o chat, o e-mail ou o
WhatsApp. O que **não** é secreto fica em `wrangler.toml → [vars]`: endereço do
site, remetente dos e-mails etc.

---

## Passo a passo

> Os comandos são para o **PowerShell** ou o terminal do VS Code, na pasta do
> projeto. Você já tem o Node/npm instalado (é o que roda o `firebase`).

### 1. Mercado Pago: credenciais

1. Acesse [mercadopago.com.br/developers/panel](https://www.mercadopago.com.br/developers/panel) → sua aplicação
   (a mesma da Public Key que já está no site).
2. **Credenciais de produção → Access Token** (começa com `APP_USR-` e é bem
   mais longo que a Public Key). Deixe a página aberta.
3. Na conta MP da escola: **cadastre uma chave PIX** (sem ela, o PIX não
   aparece) e confira **Parcelamento** e **Prazo de recebimento**.

### 2. Firebase: regras do banco e conta de serviço

**2a. Publicar as regras do Firestore** (funciona no plano gratuito):

```bash
firebase login
firebase use barra-floripa
firebase deploy --only firestore:rules
```

> Use **exatamente** `--only firestore:rules`. Um `firebase deploy` sozinho
> tenta subir as functions e pede o Blaze.

**2b. Gerar a chave da conta de serviço:**

1. Entre no [Console do Firebase](https://console.firebase.google.com) → projeto **barra-floripa**
   → ⚙️ **Configurações do projeto** → aba **Contas de serviço**.
2. Clique em **Gerar nova chave privada** e confirme. Um arquivo `.json` é baixado
   (ex.: `barra-floripa-firebase-adminsdk-xxxx.json`).
3. Deixe o arquivo em **Downloads**, **fora da pasta do projeto**. Ele será
   usado no passo 4 e apagado em seguida.

### 3. Cloudflare: conta e publicação

1. Crie a conta grátis em [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) e confirme o e-mail.
2. No terminal:

   ```bash
   cd servidor-cloudflare
   npm install
   npx wrangler login        # abre o navegador: clique em "Allow"
   npx wrangler deploy
   ```

3. Na primeira vez, o Wrangler pede para **registrar um subdomínio
   `workers.dev`**. Escolha algo como `barrafloripa`.
4. No fim aparece o endereço do servidor. **Anote-o:**

   ```
   https://barra-floripa-servidor.barrafloripa.workers.dev
   ```

> Se o site não for `https://barrafloripasurfschool.com.br`, corrija `SITE_URL`
> em `servidor-cloudflare/wrangler.toml` antes do deploy (sem barra no final).

### 4. Cloudflare: segredos

Ainda dentro de `servidor-cloudflare`, rode um comando por vez. Cada um pede o
valor **depois**: o valor **não** vai na mesma linha do comando. O que você cola
fica invisível; tecle Enter.

```bash
npx wrangler secret put MP_ACCESS_TOKEN       # cole o Access Token (passo 1)
npx wrangler secret put MP_WEBHOOK_SECRET     # por enquanto digite: provisorio
```

A chave do Firebase tem várias linhas, então é mais seguro mandá-la direto do
arquivo, sem colar. Troque pelo nome real do arquivo:

```powershell
Get-Content "$HOME\Downloads\barra-floripa-firebase-adminsdk-xxxx.json" -Raw | npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
```

Depois **apague o arquivo `.json`** e esvazie a lixeira.

Cada `secret put` já publica o servidor de novo; não precisa de outro deploy.
Para conferir os nomes cadastrados (os valores nunca aparecem):

```bash
npx wrangler secret list
```

<details>
<summary>Prefere usar o painel em vez do terminal?</summary>

Em [dash.cloudflare.com](https://dash.cloudflare.com):
1. Vá em **Workers & Pages** → `barra-floripa-servidor` → **Settings** → **Variables and Secrets** → **Add**.
2. Em **Type**, escolha **Secret**, preencha o nome e cole o valor. Para a chave do
   Firebase, abra o `.json` no Bloco de Notas e cole **tudo**, de `{` até `}`.
3. Clique em **Deploy**.

Atenção: um `npx wrangler deploy` posterior **não** apaga os segredos, mas
**sobrescreve** as `[vars]` com o que estiver no `wrangler.toml`.
</details>

**Confira se está no ar:** abra no navegador
`https://barra-floripa-servidor.barrafloripa.workers.dev/mercadopago/preference`.
A resposta certa é `{"erro":"Rota não encontrada."}`: o navegador faz GET e o
servidor só aceita POST, então essa mensagem prova que ele está respondendo.

### 5. Apontar o site para o Cloudflare

Em `js/config.js`, troque o `backendUrl` pelo endereço do passo 3, **sem barra
no final**:

```js
backendUrl: 'https://barra-floripa-servidor.barrafloripa.workers.dev',
```

Depois faça commit e `git push` para o GitHub Pages publicar.

### 6. Webhook do Mercado Pago

1. No painel da aplicação no Mercado Pago, vá em **Webhooks → Configurar notificações**.
2. **URL de produção:**
   `https://barra-floripa-servidor.barrafloripa.workers.dev/mercadopago/webhook`
3. Evento: **Pagamentos**. Clique em **Salvar**.
4. Copie a **assinatura secreta** que aparece e rode:
   ```bash
   npx wrangler secret put MP_WEBHOOK_SECRET    # cole a assinatura secreta
   ```
5. De volta ao Mercado Pago, clique em **Simular notificação** (tipo *payment*).
   Deve responder **200**. Se responder **401**, a assinatura está errada.

### 7. Teste com dinheiro real (pequeno)

1. Em **Admin → Cupons**, crie `TESTE99`: **R$ 479** em valor fixo, limite de 1
   uso, só para "Pacote 4 Aulas". Com ele, a compra fica em R$ 1,00.
2. Numa janela anônima: `reservar.html` → escolha os dias → plano de 4 aulas →
   cadastro → questionário → cupom → aceite → **Mercado Pago** → PIX.
3. Deixe o log aberto noutro terminal para acompanhar:
   `npx wrangler tail` (dentro de `servidor-cloudflare`).
4. Pague o PIX de R$ 1. Em segundos a tela vira "Pagamento confirmado" e as
   aulas aparecem agendadas.
5. No Firestore, confira:
   - `compras/{id}.status = 'pago'`;
   - o documento `creditos/compra_{id}` existe;
   - `cupons/TESTE99.usos = 1`.
6. Estorne no painel do Mercado Pago e retire os créditos em **Admin → Alunos**.
   Depois desative o cupom.

---

## Quando algo der errado

Para ver os erros, use uma destas opções:
- `npx wrangler tail`: ao vivo, deixe aberto enquanto testa;
- o painel: **Workers & Pages** → `barra-floripa-servidor` → **Logs**.

| Sintoma / mensagem no log | Causa provável | Solução |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT não configurada` | Segredo ausente ou com outro nome | `npx wrangler secret put FIREBASE_SERVICE_ACCOUNT` |
| `Unexpected token` / `FIREBASE_SERVICE_ACCOUNT incompleta` | O `.json` foi colado pela metade | Mande de novo pelo comando `Get-Content … -Raw \|` |
| `Google OAuth 400: invalid_grant` | A chave foi apagada no Firebase ou o arquivo é de outro projeto | Gere uma chave nova (passo 2b) e cadastre de novo |
| `Firestore 403` | A conta de serviço não é a do Firebase Admin | Use a chave de **Contas de serviço** do projeto barra-floripa |
| `Token recusado: Token de outro projeto` | A chave é de um projeto diferente do site | Use a chave do mesmo projeto do `js/config.js` |
| `MP_ACCESS_TOKEN não configurada` ou `Mercado Pago 401` | Token ausente ou errado (ex.: token de teste) | Cadastre o Access Token de **produção** |
| "O servidor de pagamentos recusou" logo ao clicar | `backendUrl` errado | Corrija `js/config.js` (sem barra no final) e publique |
| "Não foi possível falar com o servidor" | Endereço errado ou Worker fora do ar | Teste o link do passo 4 no navegador |
| Volta do MP e fica em "Confirmando…" para sempre | Webhook não configurado ou assinatura errada | Refaça o passo 6; no log aparece `Assinatura inválida` |
| `pago X, esperado Y` | Preço alterado no admin entre criar e pagar a compra | O crédito não é lançado: estorne ou lance o crédito manualmente |
| `Exceeded CPU time limit` (raro) | Passou dos 10 ms do plano grátis | Tente de novo; se repetir, o plano Workers Paid custa US$ 5/mês |
| `PERMISSION_DENIED` ao criar a compra (no navegador) | Regras do Firestore antigas | `firebase deploy --only firestore:rules` |

## PayPal (opcional, para estrangeiros)

1. Em [developer.paypal.com](https://developer.paypal.com) → Apps & Credentials → **Live** → Create App.
2. Cadastre as credenciais:
   ```bash
   npx wrangler secret put PAYPAL_CLIENT_ID
   npx wrangler secret put PAYPAL_SECRET
   ```
   (`PAYPAL_API` já está em `wrangler.toml` apontando para produção.)
3. Em `js/config.js`, coloque o Client ID Live em `pagamentos.paypalClientId` e
   publique. O botão do PayPal aparece sozinho no checkout.

## Manutenção

- **Mudou algo em `servidor-cloudflare/`:** rode `npx wrangler deploy` dentro da pasta.
  O `git push` **não** atualiza o Worker; ele só publica o site.
- **Trocou um segredo:** `npx wrangler secret put NOME`. Vale na hora.
- **A chave do Firebase vazou:**
  1. No Console do Firebase, vá em **Contas de serviço** → **Gerenciar
     permissões da conta de serviço** (abre o Google Cloud) → **Chaves**.
  2. Apague a chave antiga e gere uma nova.
  3. Atualize `FIREBASE_SERVICE_ACCOUNT`.
- **A regra de preço ou cupom mudou no código:** ela existe no site
  (`js/precos.js` e `js/cupons.js`) e no servidor
  (`servidor-cloudflare/src/pagamentos.js`). Mantenha os dois iguais.
  As cópias em `functions/` (Blaze) e `servidor-vercel/` só importam se um dia
  voltar a usar essas versões.
- **Quer um endereço mais bonito** (ex.: `api.barrafloripasurfschool.com.br`):
  só é possível se o domínio passar a usar o DNS do Cloudflare. Como o
  `workers.dev` funciona igual, não é necessário.
