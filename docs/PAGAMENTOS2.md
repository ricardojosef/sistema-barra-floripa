# Pagamentos em produção na Vercel (sem o plano Blaze)

[← voltar ao GUIA](GUIA.md) · versão com Firebase Blaze: [PAGAMENTOS.md](PAGAMENTOS.md)

> **Prefira o [PAGAMENTOS3.md](PAGAMENTOS3.md) (Cloudflare Workers):** também
> é grátis e sem Blaze, mas permite uso comercial e já manda os e-mails
> automáticos. Este guia da Vercel fica como alternativa.

Este guia substitui [PAGAMENTOS.md](PAGAMENTOS.md) para quem **não vai ativar o
plano Blaze** do Firebase. O Firebase continua no plano gratuito (Spark), com
login, banco de dados e regras. Só o **servidor de pagamentos** sai das Cloud
Functions e passa a rodar na **Vercel**, na pasta `servidor-vercel/`.

```
Site (GitHub Pages)  ──►  Servidor de pagamentos (Vercel)  ──►  Mercado Pago
        │                          │
        └──────── Firebase (plano gratuito: login + Firestore) ◄──┘
```

## Antes de começar: dois avisos importantes

> ⚠️ **1. Termos de uso da Vercel.** O plano gratuito (Hobby) é, pelas regras da
> própria Vercel, para **uso pessoal e não comercial**. Um servidor que recebe
> pagamentos de uma escola é uso comercial. Na prática, projetos pequenos
> costumam funcionar sem problema, mas a Vercel pode suspender o projeto. O
> plano que libera uso comercial (Pro) custa **US$ 20 por mês**, mais caro que o
> Blaze, que na prática sairia de graça. Se quiser zero risco e zero custo, o
> mesmo servidor pode ir para a Netlify ou para o Cloudflare Workers, que
> permitem uso comercial no plano gratuito. É só pedir a adaptação.

> ⚠️ **2. E-mails automáticos param de funcionar.** Boas-vindas, confirmação de
> aula, créditos e avisos ao professor eram disparados por gatilhos do banco
> (`functions/emails.js`), e esses gatilhos **só existem no Blaze**. Sem Blaze,
> nenhum e-mail automático é enviado. O resto do sistema (agenda, painel,
> créditos, pagamentos) não depende deles. Se os e-mails fizerem falta, dá para
> mover o envio para a Vercel também; é outra adaptação.

## Como funciona

```
Aluno escolhe aulas/plano/cupom → site cria compras/{id} com status 'pendente'
  → POST {backendUrl}/mercadopago/preference   (token de login do Firebase no cabeçalho)
       servidor (Vercel) recalcula preço + cupom a partir de `pacotes`/`cupons`
       cria a preferência (Checkout Pro) e devolve o link de pagamento
  → aluno paga no Mercado Pago (PIX, cartão até 12x, boleto, saldo MP)
  → volta para checkout.html?compra={id}  (tela "Confirmando seu pagamento…")
  → Mercado Pago avisa {backendUrl}/mercadopago/webhook
       servidor confere a assinatura e busca o pagamento na API
       approved  → compra 'pago' + creditos/compra_{id} + uso do cupom
       rejected  → compra 'recusado'
  → a tela vê 'pago', agenda as aulas escolhidas e mostra o sucesso
```

As regras são as mesmas da versão Firebase: só o servidor marca compra como
paga, o preço é sempre recalculado no servidor e um cupom de 100% passa por
`/compra/gratuita`. O código é uma cópia adaptada de `functions/pagamentos.js`.

## O que você vai precisar guardar (e onde)

| Item | O que é | Onde fica |
|---|---|---|
| Access Token do Mercado Pago | senha da conta MP | **só** na Vercel (variável `MP_ACCESS_TOKEN`) |
| Assinatura secreta do webhook | prova que o aviso veio do MP | **só** na Vercel (`MP_WEBHOOK_SECRET`) |
| Chave da conta de serviço do Firebase | arquivo `.json` que dá acesso total ao banco | **só** na Vercel (`FIREBASE_SERVICE_ACCOUNT`) |
| Public Key do Mercado Pago | pública | já está em `js/config.js` |

**Nenhum desses três segredos** vai para o código, o git, o chat, o e-mail ou o
WhatsApp. A chave da conta de serviço é a mais perigosa: com ela, qualquer
pessoa pode ler e apagar todo o banco.

---

## Passo a passo

### 1. Mercado Pago: credenciais

1. Acesse [mercadopago.com.br/developers/panel](https://www.mercadopago.com.br/developers/panel) → sua aplicação
   (a mesma da Public Key que já está no site).
2. **Credenciais de produção → Access Token** (começa com `APP_USR-`, é bem
   mais longo que a Public Key). Deixe a página aberta; você vai colar no passo 4.
3. Na conta MP da escola: **cadastre uma chave PIX** (sem ela o PIX não aparece)
   e confira **Parcelamento** e **Prazo de recebimento**.

### 2. Firebase: regras do banco e conta de serviço

**2a. Publicar as regras do Firestore** (funciona no plano gratuito):

```bash
npm install -g firebase-tools
firebase login
firebase use barra-floripa
firebase deploy --only firestore:rules
```

> Use **exatamente** `--only firestore:rules`. Um `firebase deploy` sem isso
> tenta subir as functions e pede o Blaze.

**2b. Gerar a chave da conta de serviço:**

1. [Console do Firebase](https://console.firebase.google.com) → projeto
   **barra-floripa** → ⚙️ **Configurações do projeto** → aba **Contas de serviço**.
2. **Gerar nova chave privada** → confirmar. Um arquivo `.json` será baixado.
3. Deixe esse arquivo **fora da pasta do projeto** (ex.: em Downloads). Você vai
   abrir com o Bloco de Notas e copiar o conteúdo no passo 4. Depois, apague.

### 3. Vercel: criar o projeto

O jeito mais simples é ligar a Vercel ao repositório do GitHub. Assim, cada
`git push` atualiza o servidor sozinho.

1. Garanta que o código está no GitHub (`git push` da branch `main`).
2. Crie a conta em [vercel.com](https://vercel.com) → **Continue with GitHub**.
3. **Add New… → Project** → escolha o repositório `sistema-barra-floripa` → **Import**.
4. Na tela de configuração:
   - **Project Name:** `barra-floripa-pagamentos` (vira o endereço
     `barra-floripa-pagamentos.vercel.app`; se o nome estiver ocupado, use outro
     e anote).
   - **Framework Preset:** `Other`.
   - **Root Directory:** clique em **Edit** e escolha **`servidor-vercel`**.
     ⚠️ Este é o passo mais importante: sem ele a Vercel tenta publicar o site
     inteiro.
   - Build and Output Settings: deixe tudo como está.
5. Abra **Environment Variables** e siga o passo 4 antes de clicar em Deploy.

<details>
<summary>Alternativa sem GitHub (pelo terminal)</summary>

```bash
cd servidor-vercel
npx vercel login
npx vercel link        # crie um projeto novo, ex.: barra-floripa-pagamentos
npx vercel env add MP_ACCESS_TOKEN production          # cola o valor quando pedir
npx vercel env add FIREBASE_SERVICE_ACCOUNT production # idem (conteúdo do .json)
npx vercel env add MP_WEBHOOK_SECRET production
npx vercel env add SITE_URL production
npx vercel --prod
```

Como no Firebase, o valor **não** vai na mesma linha do comando: ele é pedido
depois. Para atualizar o servidor depois, rode `npx vercel --prod` de novo
dentro de `servidor-vercel`.
</details>

### 4. Vercel: variáveis de ambiente

Em **Environment Variables** (na tela do passo 3, ou depois em
**Settings → Environment Variables**), cadastre uma por uma:

| Key (nome) | Value (valor) |
|---|---|
| `SITE_URL` | `https://barrafloripasurfschool.com.br` (sem barra no final) |
| `MP_ACCESS_TOKEN` | o Access Token de produção (passo 1) |
| `FIREBASE_SERVICE_ACCOUNT` | **todo** o conteúdo do arquivo `.json` (passo 2b), de `{` até `}` |
| `MP_WEBHOOK_SECRET` | por enquanto, digite `provisorio`; o valor real vem no passo 6 |

- Marque **Sensitive** nos três segredos, se a opção aparecer. Assim, nem você
  consegue ver o valor depois, só trocar.
- Ambiente: **Production** (pode marcar Preview também).
- Clique em **Deploy** e espere ficar verde (**Ready**), cerca de 1 minuto.
- Agora apague o arquivo `.json` do computador e esvazie a lixeira.

> Se o `.json` colado der erro, cole-o em base64. No PowerShell:
> `[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\Users\USER\Downloads\arquivo.json"))`.
> O servidor aceita os dois formatos.

**Confira se subiu:** abra no navegador
`https://barra-floripa-pagamentos.vercel.app/api/mercadopago/preference`.
A resposta certa é `{"erro":"Rota não encontrada."}`, porque o navegador faz GET
e o servidor só aceita POST. Isso prova que o servidor está no ar. Se aparecer
`500` ou uma página de erro da Vercel, veja a tabela de problemas no fim.

### 5. Apontar o site para a Vercel

Em `js/config.js`, troque o `backendUrl`:

```js
backendUrl: 'https://barra-floripa-pagamentos.vercel.app/api',
```

Use o seu endereço real, terminando em `/api`, **sem barra no final**. Depois
faça commit e `git push` para o GitHub Pages publicar.

### 6. Webhook do Mercado Pago

1. Painel da aplicação no Mercado Pago → **Webhooks → Configurar notificações**.
2. **URL de produção:**
   `https://barra-floripa-pagamentos.vercel.app/api/mercadopago/webhook`
3. Evento: **Pagamentos**. Salvar.
4. Copie a **assinatura secreta** que aparece.
5. Na Vercel: **Settings → Environment Variables** → `MP_WEBHOOK_SECRET` → **Edit**
   → cole a assinatura → Save.
6. ⚠️ **Variável alterada só vale depois de um novo deploy.** Vá em
   **Deployments** → no deploy mais recente, menu **⋯ → Redeploy**.
7. De volta ao Mercado Pago, use **Simular notificação** (tipo *payment*). Ela deve
   responder **200**. Se responder **401**, a assinatura está errada ou faltou o Redeploy.

### 7. Teste com dinheiro real (pequeno)

1. Admin → Cupons → crie `TESTE99` de **R$ 479** em valor fixo, limite de 1 uso,
   só para "Pacote 4 Aulas" (a compra fica em R$ 1,00).
2. Numa janela anônima: `reservar.html` → escolha os dias → plano de 4 aulas →
   cadastro → questionário → cupom → aceite → **Mercado Pago** → PIX.
3. Pague o PIX de R$ 1. Em segundos a tela muda para "Pagamento confirmado" e as
   aulas aparecem agendadas.
4. No Firestore, confira: `compras/{id}.status = 'pago'`, `creditos/compra_{id}`
   e `cupons/TESTE99.usos = 1`.
5. Estorne no painel do Mercado Pago e retire os créditos em **Admin → Alunos**.
   Depois desative o cupom.

---

## Quando algo der errado

Os erros do servidor aparecem na Vercel → projeto → **Logs** (filtre por *Error*).

| Sintoma | Causa provável | Solução |
|---|---|---|
| Logs: `FIREBASE_SERVICE_ACCOUNT não configurada` | Variável ausente, ou criada depois do deploy | Cadastre a variável e faça **Redeploy** |
| Logs: `Unexpected token` / `JSON` | O `.json` foi colado pela metade | Cole de novo, inteiro, ou use a versão em base64 |
| Logs: `MP_ACCESS_TOKEN não configurada` ou `Mercado Pago 401` | Token ausente ou errado (ex.: token de teste) | Use o Access Token de **produção** e faça Redeploy |
| "O servidor de pagamentos recusou" logo ao clicar | `backendUrl` errado (sem `/api`, ou com barra no final) | Corrija `js/config.js` e publique |
| "Não foi possível falar com o servidor" | Endereço da Vercel errado, ou deploy com falha | Teste o link do passo 4 no navegador |
| Abre a página de login da Vercel em vez do servidor | Você usou um endereço de *preview* (com letras aleatórias) | Use o endereço de produção, `<projeto>.vercel.app` |
| Volta do MP e fica em "Confirmando…" para sempre | Webhook não configurado, assinatura errada ou faltou Redeploy | Refaça o passo 6; nos Logs aparece `Assinatura inválida` |
| Logs: `pago X, esperado Y` | Preço alterado no admin entre criar e pagar a compra | O crédito não é lançado: estorne ou lance o crédito manualmente |
| `PERMISSION_DENIED` ao criar a compra | Regras do Firestore antigas | Rode `firebase deploy --only firestore:rules` |

## PayPal (opcional, para estrangeiros)

1. [developer.paypal.com](https://developer.paypal.com) → Apps & Credentials → **Live** → Create App.
2. Na Vercel, cadastre `PAYPAL_CLIENT_ID` e `PAYPAL_SECRET` (valores Live) e
   `PAYPAL_API = https://api-m.paypal.com`. Depois faça **Redeploy**.
3. Em `js/config.js`, coloque o Client ID Live em `pagamentos.paypalClientId` e
   publique. O botão do PayPal aparece sozinho no checkout.

## Manutenção

- **Mudou algo em `servidor-vercel/`?** Basta `git push`; a Vercel publica sozinha.
  (Pelo terminal: `npx vercel --prod` dentro da pasta.)
- **Trocou um segredo?** Edite a variável e faça **Redeploy**.
- **Chave do Firebase vazou?** Console do Firebase → Contas de serviço → gerencie
  as chaves no Google Cloud → apague a chave antiga, gere outra e atualize
  `FIREBASE_SERVICE_ACCOUNT`.
- **Regra de preço ou cupom mudou no código?** Ela existe em três lugares:
  `js/cupons.js`/`js/precos.js` (site), `servidor-vercel/lib/pagamentos.js`
  (Vercel) e `functions/pagamentos.js` (versão Blaze, hoje sem uso). Mantenha
  pelo menos os dois primeiros iguais.
- A pasta `functions/` continua no projeto para o caso de um dia ativar o
  Blaze (que também traria de volta os e-mails). Enquanto isso, ela não é usada.
