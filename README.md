# Painel Comercial NAK

Dashboard de vendas da NAK ligado à API do CRM DataCrazy, com login por usuário e perfis de acesso.

## Como funciona

```
DataCrazy (API, só leitura)
   │  /api/sync  ← Vercel Cron 1x/dia (completa) + GitHub Actions de hora em hora (incremental)
   ▼
Postgres (Neon)  pipelines · etapas · vendedores · leads · negocios · negocio_itens · sincronizacoes
   │  /api/dados (precisa de login)
   ▼
public/index.html  abas Visão geral, Vendedores, Curva ABC, Produtos, Carteira de clientes, Funil e orçamentos
```

- **A sincronização nunca altera o CRM**: só faz GET na API do DataCrazy. A única escrita é o repasse de carteira (abaixo), feito por um administrador.
- **Completa** (todo dia às 5h30 de Brasília): relê negócios e leads por janelas mensais e tira do banco os negócios que não existem mais no CRM.
- **Incremental** (de hora em hora, das 7h às 20h, de segunda a sábado): relê os negócios movidos ou criados nos últimos 3 dias e busca leads que faltam.
- Respeita o limite da API (60 requisições por minuto por rota) e espera quando recebe 429.
- O histórico de cada sincronização fica na tabela `sincronizacoes` (com o erro, se houver).

## Colocar no ar (uma vez)

1. **Vercel → Add New → Project**, importe este repositório. Framework: *Other*. Não precisa de comando de build.
2. **Storage → Create Database → Neon (Postgres)** e ligue ao projeto. Isso cria `DATABASE_URL`.
3. **Settings → Environment Variables**: preencha as variáveis do arquivo `.env.example` (`DATACRAZY_TOKEN`, `PAINEL_SENHA`, `SESSAO_SEGREDO`, `CRON_SECRET`).
4. **Deployments → Redeploy** para as variáveis valerem.
5. Rode a primeira carga completa (cria as tabelas sozinha):
   ```
   curl -H "Authorization: Bearer <CRON_SECRET>" "https://<seu-painel>.vercel.app/api/sync?tipo=completa"
   ```
6. **GitHub → Settings → Secrets and variables → Actions**: crie `PAINEL_URL` (endereço do painel) e `CRON_SECRET` (o mesmo da Vercel) para ligar a sincronização de hora em hora.

Abra o endereço do painel e entre com o e-mail `admin` e a senha `PAINEL_SENHA`. Em **Acessos**, crie o seu acesso de administrador e os dos supervisores e vendedores.

## Acessos

| Perfil | Vê | Pode |
|---|---|---|
| Administrador | o painel inteiro | criar, alterar e desativar qualquer acesso |
| Supervisor | o painel inteiro | criar, alterar e desativar acessos de vendedores |
| Vendedor | só os negócios em que é o responsável no CRM (e os clientes e produtos deles) | trocar a própria senha |

- O filtro do vendedor é aplicado no servidor (`lib/dados.js`), então ele não consegue ver dados de outros nem mexendo na página.
- O vendedor é ligado ao atendente do DataCrazy pelo id (campo "Vendedor no CRM").
- Senhas guardadas com PBKDF2-SHA256. Trocar a senha, desativar ou mudar o perfil encerra as sessões abertas daquela pessoa.
- `admin` + `PAINEL_SENHA` é o acesso de emergência: sempre funciona enquanto a variável existir. Use uma senha forte.
- A tabela `usuarios` é criada sozinha no primeiro login depois da atualização.

## Carteira de cada vendedor e repasse

- O vendedor de cada negócio é o **responsável (atendente) do negócio no CRM DataCrazy**. Pedidos que vêm da Omie entram com o atendente cujo e-mail é o de quem digitou o pedido (fluxo n8n); se o negócio já tinha responsável, ele é mantido.
- Na Carteira de clientes, o cliente (agrupado pelo nome) aparece com o **vendedor principal**: quem mais faturou com ele; sem faturamento, quem tem os negócios em aberto. O perfil vendedor vê só os negócios em que é o responsável.
- **Repassar carteira** (só administrador): abra o cliente e clique em "⇄ Repassar carteira". O painel troca o responsável de **todos** os negócios dos leads marcados no CRM (inclusive faturados) e, se marcado, o do lead. Como a mudança é no CRM, a sincronização não desfaz. Nada é apagado.
- Cada repasse fica na tabela `repasses` (quem, quando, de quem, para quem, motivo, negócios alterados e erros) e aparece em Acessos → Repasses de carteira. Repetir um repasse é seguro: o que já está com o novo vendedor é pulado.
- Pedidos novos que a Omie mandar depois seguem a regra do fluxo (quem digitou o pedido).

## Desenvolvimento

```
npm install
npm test        # banco em memória (PGlite) + API DataCrazy simulada com dados anônimos
node test/render_repasse.cjs 1400 /tmp   # telas do repasse (Playwright)
```
