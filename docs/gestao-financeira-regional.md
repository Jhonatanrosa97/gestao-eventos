# Gestão financeira regional

## Conferência e conciliação

Um pagamento com destino à congregação pode ser confirmado pelo líder autorizado daquele grupo ou por um administrador da organização. A autorização é verificada no contexto da operação e na função que bloqueia e atualiza a linha. A data efetiva é informada no fuso America/Sao_Paulo. A decisão cria o crédito do participante e registra autor, conferente e justificativa. Recebimentos diretos da organização e repasses exigem administrador distinto do autor. Rejeições e estornos continuam sob conferência administrativa independente. A migration não decide nenhum lançamento existente.

A custódia da congregação é a soma de recebimentos confirmados destinados a ela, deduzidos os repasses confirmados. O repasse exige comprovante privado e identificador bancário. Espaços e hífens são removidos e as letras são normalizadas antes da verificação de unicidade. O registro e a confirmação conferem o saldo da congregação. A confirmação usa o bloqueio transacional já existente de custódia e não gera crédito para participantes. Pode haver vários repasses parciais ou um integral. Só lançamentos confirmados alteram o saldo. Uma reversão de repasse devolve o valor à custódia. A reversão de um recebimento de participante é bloqueada quando causaria saldo negativo de custódia.

Os preços e as datas de lotes permanecem. Dinheiro confirmado com data efetiva entra no mesmo acumulador de R$ 50 de Pix e cartão. Créditos, comprovantes, estornos e garantia continuam na trilha existente. RLS e os 18 gatilhos são preservados. Para upload privado, o escopo existente de recibos passa a aceitar também uma operação de repasse elegível. O novo registro de promoção tem RLS e nenhum acesso direto pelo aplicativo.

## Promoção administrativa posterior

A operação privilegiada `app_private.grant_regional_administrator` usa o mesmo vínculo `organization_admins` do administrador atual. A função exige IDs de uma organização, um administrador ativo confirmado, um líder ativo confirmado dentro da mesma organização e uma justificativa. Ela registra a concessão no mesmo commit de banco, preserva os vínculos anteriores e é idempotente. Não há execução por `anon`, `authenticated` ou `service_role`.

Em janela autorizada à parte, um operador PostgreSQL confronta os IDs da conta existente de Elias Sottana e do administrador responsável com os vínculos oficiais e com a titularidade confirmada. Interromper se houver ambiguidade ou se o alvo já tiver um papel inesperado. Só então executar a função em transação, conferir o vínculo e a entrada de auditoria e validar acesso com a própria conta de Elias. A migration cria a capacidade de promoção sem promovê-lo.

Depois da aprovação específica, o operador pode usar estes parâmetros no psql com os IDs verificados. A etapa é separada da migration.

```sql
begin;
select app_private.grant_regional_administrator(
  :'organizacao_id'::uuid, :'administrador_responsavel_id'::uuid,
  :'elias_id'::uuid, :'motivo_aprovado'
);
select exists (
  select 1 from public.organization_admins
  where organization_id = :'organizacao_id'::uuid and user_id = :'elias_id'::uuid
) as vinculo_confirmado;
select count(*) as auditorias
from app_private.regional_administrator_audit
where organization_id = :'organizacao_id'::uuid and administrator_id = :'elias_id'::uuid;
-- Conferir os resultados antes de decidir entre COMMIT e ROLLBACK.
```

## Publicação

1. Identificar o histórico remoto e as dependências já aplicadas, inclusive a migration de Dinheiro e Cancelamento. Preparar uma captura nova do PostgreSQL, histórico e Storage privado. Validar SHA-256 e restaurar isoladamente.
2. Ensaiar a migration no clone, conferir lotes, fuso, registros, 18 proteções, escopos de leitura e escrita e invariantes de custódia. Verificar que nenhum lançamento pendente foi confirmado pela DDL. Ensaiar as duas contas administrativas apenas no clone.
3. Montar o build de produção a partir do commit revisado e validar o pacote, o destino e o SHA-256. Reconfirmar a implantação recuperável no Cloudflare. Executar dry-run remoto e parar se o plano divergir da janela aprovada.
4. Após autorização, aplicar a migration e conferir catálogo, inventário e segurança antes do deploy. Conferir rotas e configuração Pix no site e a operação no celular com contas autorizadas, utilizando dados fictícios somente no ambiente isolado.
5. Em falha do frontend, recuperar a implantação anterior. Se houver efeitos no banco, congelar a operação afetada e preservar os lançamentos e auditorias. Ensaiar uma correção reversível ou conciliar com o backup antes de qualquer restauração. A promoção do segundo administrador é uma decisão de produção separada.
