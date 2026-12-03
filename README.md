# Evento em Dia

Plataforma de inscrições e gestão financeira para eventos de igrejas.

- O protótipo da Etapa 1 está em `prototipo/index.html`. Abra o arquivo para navegar com dados fictícios.
- A Etapa 2 adiciona uma aplicação React e TypeScript com Supabase Auth e uma primeira migração PostgreSQL.

## Rodar a Etapa 2

Use Node.js 22.12 ou superior na série 22, ou Node.js 24 ou superior.

```sh
npm ci
cp .env.example .env.local
npm run dev
```

Em `.env.local`, informe a URL e a chave **publishable** do projeto Supabase de desenvolvimento. São os únicos dados do Supabase necessários no navegador. Mantenha as credenciais administrativas no ambiente seguro do administrador.

### Configurar o Supabase de desenvolvimento

1. Aplique `supabase/migrations/20261202000000_foundation.sql` uma vez no SQL Editor de um banco de desenvolvimento vazio. Use a ordem dos arquivos para aplicar novas migrações.
2. Em Authentication, habilite e-mail e senha e desabilite o cadastro aberto. Configure a Site URL como `http://localhost:5173` e permita o redirecionamento exato `http://localhost:5173/?recuperar=1`. Se sua porta mudar, ajuste os dois endereços.
3. Crie três contas fictícias na administração do Auth e copie seus UUIDs. Para testar recuperação, use uma caixa de teste sob seu controle. A entrega depende da configuração de e-mail do projeto. Consulte [a documentação de SMTP do Supabase](https://supabase.com/docs/guides/auth/auth-smtp) antes de habilitar envio a destinatários externos.
4. Em um banco de desenvolvimento vazio, abra `supabase/dev-fixture.sql` no SQL Editor, substitua os três UUIDs marcados pelos IDs das contas fictícias e execute. Entre com cada conta para conferir os eventos permitidos e tente recuperar uma senha.

A autorização vem das associações no banco. Administradores são atribuídos por organização, líderes por grupo de um evento e participantes pela própria inscrição. Contas podem ter mais de uma associação. Para revogar a leitura na aplicação, desative o perfil no banco. Para bloquear novos logins, bloqueie também a conta no Supabase Auth.

## Cadastro de igrejas e eventos

Depois da migração inicial, aplique `supabase/migrations/20261203000000_churches_and_events.sql`. Entre como administrador e abra **Igrejas e eventos** na tela **Seus eventos**. Selecione uma organização para cadastrar ou editar igrejas e eventos. O formulário de eventos aceita preço em reais e datas opcionais, e o banco guarda os valores em centavos.

## Vínculos de líderes

Aplique `supabase/migrations/20261203010000_leader_assignments.sql` depois da migração de cadastros. No painel administrativo, selecione a organização e abra **Vínculos de líderes**. Escolha o evento, a igreja e um líder elegível. A aplicação cria ou reutiliza o grupo daquele par de evento e igreja. É possível atribuir mais de um líder ou remover um vínculo.

O cadastro de elegibilidade de uma conta na organização (`organization_leaders`) é feito pelo operador do ambiente nesta etapa. A migração preserva os grupos que já existiam e preenche a elegibilidade a partir de seus vínculos. Grupos legados sem igreja cadastrada continuam aparecendo pelo nome original. O fluxo de convites e o cadastro de novas contas pela interface serão tratados na próxima etapa.

Ao entrar, o líder vê suas igrejas por evento. As políticas do banco protegem também consultas diretas à API. As contas e os dados usados para desenvolvimento são fictícios.

## Verificações locais

```sh
npm test
npm run build
```

A suíte aplica a migração em PostgreSQL via PGlite e exercita isolamento entre participantes, grupos, eventos e organizações, bloqueio de perfil, falta de acesso anônimo e permissões de escrita no cadastro. A identidade é simulada para testar as políticas. O login, a recuperação por e-mail e a integração com o Supabase hospedado exigem um teste separado com o projeto de desenvolvimento.
