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

## Denominações, congregações e responsáveis

Aplique a migração `20261203070000_congregation_directory.sql` depois das migrações financeiras. Cada organização pode estar vinculada a uma denominação e mantém suas próprias congregações, eventos, inscrições e pagamentos.

Em **Congregações e Líderes**, o administrador pode cadastrar, pesquisar, editar ou inativar congregações e consultar as inscrições por evento. Também pode cadastrar vários responsáveis, indicar nomes de exibição e vincular contas que já aceitaram convite. O vínculo por evento continua necessário. Nas organizações denominacionais, o líder também precisa de um cadastro ativo com a conta vinculada à congregação; remover esse vínculo revoga as atribuições anteriores. Inativar uma congregação impede novos vínculos de líderes e mantém o histórico.

Cargas com nomes de responsáveis ficam fora do código-fonte. A associação de uma conta administrativa à organização é feita pelo operador do ambiente após verificar a identidade.

## Vínculos de líderes

Aplique `supabase/migrations/20261203010000_leader_assignments.sql` depois da migração de cadastros. No painel administrativo, selecione a organização e abra **Vínculos de líderes**. Escolha o evento, a igreja e um líder elegível. A aplicação cria ou reutiliza o grupo daquele par de evento e igreja. É possível atribuir mais de um líder ou remover um vínculo.

A migração preserva os grupos que já existiam e preenche a elegibilidade a partir de seus vínculos. Grupos legados sem igreja cadastrada continuam aparecendo pelo nome original.

Ao entrar, o líder vê suas igrejas por evento. As políticas do banco protegem também consultas diretas à API. As contas e os dados usados para desenvolvimento são fictícios.

## Convites e inscrições

Aplique `supabase/migrations/20261203020000_invitations.sql` depois da migração de vínculos.

1. No painel **Convites e inscrições**, gere um convite de líder como administrador ou um convite de participante como administrador ou líder do grupo. Para participantes, confirme o grupo e o valor individual. O preço do evento vem preenchido como sugestão.
2. Copie o link privado e compartilhe diretamente com a pessoa convidada. O link dura sete dias e exige a conta autenticada com o e-mail convidado e confirmado.
3. O convidado entra com a conta existente ou cria uma conta de Auth, confirma o e-mail e reabre o convite se trocou de navegador. Para contas novas, habilite cadastro por e-mail com confirmação em Auth; a própria conta de Auth não concede acesso aos dados do aplicativo.
4. Ao aceitar, o líder entra na lista da organização e pode ser vinculado no painel **Vínculos de líderes**. O participante recebe sua inscrição no grupo e vê o valor em **Minhas inscrições**.

O ambiente de desenvolvimento usa uma caixa SMTP de captura e destinatários fictícios. O app gera o link privado para compartilhamento manual. A confirmação de e-mail da conta nova é enviada pelo Supabase Auth.

## Pagamentos parciais

Aplique `supabase/migrations/20261203030000_payments.sql` depois da migração de convites. A migração cria o bucket privado `payment-receipts`.

- Na própria inscrição, o participante informa valor, data e meio de pagamento. Pode anexar JPG, PNG ou PDF de até 5 MB. O envio fica aguardando conferência.
- Em **Conferência de pagamentos**, o líder do grupo pode baixar o anexo, verificar o recebimento e confirmar o pagamento ou rejeitá-lo com motivo. Somente confirmações do líder geram lançamentos no saldo.
- Em **Minhas inscrições**, use **Atualizar saldo** para consultar o estado após a conferência. Valores excedentes aparecem separados. O histórico mantém os pagamentos informados e as respostas.

Os testes locais verificam permissões, upload, confirmação, rejeição e confirmação repetida. Esta etapa usa registros de teste e simula o recebimento bancário.

## Pix, recebimentos manuais e estornos

Depois das migrações de relatórios, aplique `20261203050000_event_pix.sql` e `20261203060000_manual_payments_and_reversals.sql` na ordem.

- O administrador configura o Pix em **Igrejas e eventos → Configurações de pagamento do evento**. Os participantes com inscrição no evento veem a chave e as instruções em **Como pagar**. Indique que os dados são de teste quando usar chaves fictícias.
- A opção de aceitar comprovantes vale para novos envios. Comprovantes já registrados permanecem disponíveis aos perfis autorizados.
- O líder registra valores que já conferiu em **Lançamentos e estornos**, selecionando o grupo e a inscrição. A confirmação manual atualiza o saldo e fica registrada na auditoria.
- O estorno exige justificativa e confirmação. Ele retira o valor do saldo confirmado e do CSV vigente, e preserva o pagamento original, o motivo, a data e o responsável no histórico de auditoria.

## Painel financeiro e relatórios

Aplique `supabase/migrations/20261203040000_financial_reports.sql` depois da migração de pagamentos. O painel do administrador mostra as organizações que ele administra. O líder vê apenas os grupos que lhe foram atribuídos. O saldo individual do participante continua na própria inscrição.

- O resumo e a tabela aceitam filtros por organização, evento, igreja ou grupo e situação da inscrição. Os cartões seguem os mesmos filtros da tabela. O valor em conferência aparece separado e ainda integra o saldo em aberto.
- O CSV de inscrições inclui os resultados dos filtros em todas as páginas. O CSV de pagamentos confirmados usa o período opcional sobre a data informada do pagamento e os filtros de organização, evento e grupo.
- Os relatórios contêm dados de teste no projeto de desenvolvimento. Os CSVs usam UTF-8, separador ponto e vírgula e valores em reais com vírgula decimal.

## Identidade visual por evento

Aplique `20261203080000_event_branding.sql` para habilitar a seleção **Identidade visual** no cadastro de eventos. Selecione **Alta Frequência 2027** apenas no evento que usar essa marca. A chave visual é opcional, e eventos sem chave usam o visual padrão.

A migração `20261203090000_event_drafts_and_price_adjustments.sql` permite salvar datas a confirmar e cadastrar eventos em rascunho. Rascunhos ficam restritos ao administrador e só aceitam grupos depois de abertos. No painel **Convites e inscrições**, líderes autorizados e administradores podem ajustar o preço de uma inscrição, com justificativa. O ajuste fica auditado e mantém o preço padrão do evento e os pagamentos já confirmados.

A página do retiro está em `/eventos/alta-frequencia-2027/`. Ela usa apenas os dados institucionais do evento. O acesso do participante continua no login do Evento em Dia, com uma faixa da marca quando aberto pela página do retiro.

Cada tema tem chave, paleta, identidade e arquivos em um registro independente em `src/eventBranding.ts`. As versões PNG originais do Alta Frequência estão em `public/brand/alta-frequencia-2027/`.

## Instalação do PWA

Gere a versão de teste com `npm run build` e abra com `npm run preview`. A instalação precisa de HTTPS ou de `localhost` no próprio dispositivo. Para testar em um celular físico, sirva o build em um ambiente de desenvolvimento HTTPS e cadastre a origem e o retorno de recuperação nas URLs de autenticação do Supabase antes de gerar convites.

Use **Instalar aplicativo** quando o navegador mostrar essa opção. No iPhone, abra no Safari, toque em **Compartilhar** e escolha **Adicionar à Tela de Início**. Após instalar, autenticação, inscrições, comprovantes e pagamentos continuam exigindo conexão. O service worker guarda apenas a página de aviso de falta de conexão.

## Verificações locais

```sh
npm test
npm run build
```

A suíte aplica a migração em PostgreSQL via PGlite e exercita isolamento entre participantes, grupos, eventos e organizações, bloqueio de perfil, falta de acesso anônimo e permissões de escrita no cadastro. A identidade é simulada para testar as políticas. O login, a recuperação por e-mail e a integração com o Supabase hospedado exigem um teste separado com o projeto de desenvolvimento.

O teste de restauração cria uma cópia da base fictícia em memória, abre a cópia em outra instância e compara inscrições, pagamentos, saldos, vínculos de líderes e referências a comprovantes. Também verifica o acesso de dois líderes após a restauração. Antes do piloto, repita a conferência em um projeto Supabase de teste restaurado a partir do backup e abra um arquivo recuperado do bucket privado. Os arquivos do bucket precisam de uma cópia própria.
