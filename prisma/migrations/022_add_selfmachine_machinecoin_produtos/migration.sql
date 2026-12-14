-- Cobranca da SelfMachine (mensalidade dos sistemas) e da MachineCoin (painel
-- cyberpix proprio) no mesmo modulo da Machine Pay, separados por produto.
ALTER TYPE "MachinePayProduto" ADD VALUE IF NOT EXISTS 'SELFMACHINE';
ALTER TYPE "MachinePayProduto" ADD VALUE IF NOT EXISTS 'MACHINECOIN';

-- Contrato SaaS de origem (cliente da cobranca SelfMachine).
ALTER TABLE "machinepay_clientes" ADD COLUMN IF NOT EXISTS "saas_cliente_id" INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS "machinepay_clientes_saas_cliente_id_key"
  ON "machinepay_clientes"("saas_cliente_id");

INSERT INTO "Empresa" ("nome", "createdAt", "updatedAt")
VALUES ('MachineCoin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("nome") DO NOTHING;
INSERT INTO "Empresa" ("nome", "createdAt", "updatedAt")
VALUES ('SelfMachine', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("nome") DO NOTHING;
