-- O mesmo cliente do painel cyberpix (mesmo usr) pode estar na Machine Pay e na
-- MachineCoin: o ID do painel passa a ser unico por produto, nao no banco todo.
DROP INDEX IF EXISTS "machinepay_clientes_painel_usr_id_key";
CREATE UNIQUE INDEX IF NOT EXISTS "machinepay_clientes_produto_painel_usr_id_key"
  ON "machinepay_clientes"("produto", "painel_usr_id");
