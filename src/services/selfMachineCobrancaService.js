// Cobranca da SelfMachine (produto SELFMACHINE do modulo Machine Pay): cada
// contrato SaaS (SelfMachine > Contratos) vira um cliente da cobranca, com a
// mensalidade do contrato como valor fixo. Valores editados na tela de
// cobranca (valoresPersonalizados) nao sao sobrescritos pela sincronizacao.

const prisma = require("../config/prisma");

const PRODUTO = "SELFMACHINE";
const INTERVALO_MINUTOS = 60;

let sincronizacaoEmAndamento = null;
let ultimaSincronizacao = null;
let timer = null;

// Sistema pausado suspende a cobranca; os demais estados seguem cobrando.
const STATUS_CLIENTE = {
  ATIVO: "ATIVO",
  ATRASADO: "ATIVO",
  ENTREGUE: "ATIVO",
  PAUSADO: "SUSPENSO",
};

/**
 * Dia de vencimento a partir do inicio da mensalidade (1 a 28).
 * @param {Date|null} data
 * @returns {number}
 */
function diaVencimento(data) {
  const dia = data ? new Date(data).getUTCDate() : 10;
  return Math.min(28, Math.max(1, dia || 10));
}

/**
 * Converte o contrato SaaS para os campos do cliente da cobranca.
 * @param {object} contrato
 * @returns {object}
 */
function lerContrato(contrato) {
  const mensalidade = Number(contrato.valorMensalidade || 0);
  return {
    nome: `${contrato.nomeCliente} · ${contrato.nomeSistema}`.slice(0, 255),
    valorFixo: mensalidade,
    semMensalidade: mensalidade <= 0,
    diaVencimento: diaVencimento(contrato.dataInicioMensalidade),
    status: STATUS_CLIENTE[contrato.statusSistema] || "ATIVO",
    observacoes: contrato.linkSistema ? `Sistema: ${contrato.linkSistema}` : null,
  };
}

async function executar({ origem = "manual" } = {}) {
  const inicio = Date.now();
  const agora = new Date();
  const [contratos, existentes] = await Promise.all([
    prisma.saasCliente.findMany(),
    prisma.machinePayCliente.findMany({
      where: { produto: PRODUTO, saasClienteId: { not: null } },
    }),
  ]);
  const porContrato = new Map(existentes.map((c) => [c.saasClienteId, c]));
  const resumo = { criados: 0, atualizados: 0, inativados: 0, removidos: 0 };

  for (const contrato of contratos) {
    const dados = lerContrato(contrato);
    const existente = porContrato.get(contrato.id);

    if (!existente) {
      await prisma.machinePayCliente.create({
        data: { ...dados, produto: PRODUTO, saasClienteId: contrato.id },
      });
      resumo.criados += 1;
      continue;
    }

    // Nome, vencimento e observacoes editados no GK ficam como estao.
    const data = { status: dados.status };
    if (!existente.valoresPersonalizados) {
      data.valorFixo = dados.valorFixo;
      data.semMensalidade = dados.semMensalidade;
    }
    await prisma.machinePayCliente.update({ where: { id: existente.id }, data });
    resumo.atualizados += 1;
  }

  // Contrato apagado: inativa quem ja tem pagamento lancado, apaga o resto.
  const ativos = new Set(contratos.map((c) => c.id));
  for (const existente of existentes) {
    if (ativos.has(existente.saasClienteId)) continue;
    const comLancamento = await prisma.machinePayCobranca.count({
      where: { clienteId: existente.id, movimentacaoId: { not: null } },
    });
    if (comLancamento) {
      if (existente.status !== "INATIVO") {
        await prisma.machinePayCliente.update({
          where: { id: existente.id },
          data: { status: "INATIVO" },
        });
        resumo.inativados += 1;
      }
    } else {
      await prisma.machinePayCliente.delete({ where: { id: existente.id } });
      resumo.removidos += 1;
    }
  }

  return {
    ok: true,
    em: agora,
    origem,
    duracaoSegundos: Math.round((Date.now() - inicio) / 1000),
    clientes: contratos.length,
    ...resumo,
  };
}

/**
 * Sincroniza os contratos SaaS com os clientes da cobranca SelfMachine.
 * @param {{ origem?: string }} opcoes
 * @returns {Promise<object>}
 */
function sincronizar(opcoes = {}) {
  if (!sincronizacaoEmAndamento) {
    sincronizacaoEmAndamento = executar(opcoes)
      .then((resultado) => {
        ultimaSincronizacao = resultado;
        return resultado;
      })
      .catch((error) => {
        ultimaSincronizacao = {
          ok: false,
          em: new Date(),
          origem: opcoes.origem || "manual",
          erro: error.message,
        };
        throw error;
      })
      .finally(() => {
        sincronizacaoEmAndamento = null;
      });
  }
  return sincronizacaoEmAndamento;
}

function getStatusSincronizacao() {
  return {
    configurado: true,
    emAndamento: Boolean(sincronizacaoEmAndamento),
    intervaloMinutos: INTERVALO_MINUTOS,
    ultima: ultimaSincronizacao,
  };
}

function iniciarSincronizacaoAutomatica() {
  if (timer) return;
  const rodar = () =>
    sincronizar({ origem: "automatica" }).catch((error) =>
      console.error("[selfmachine] sincronizacao da cobranca falhou:", error.message),
    );
  setTimeout(rodar, 75 * 1000);
  timer = setInterval(rodar, INTERVALO_MINUTOS * 60 * 1000);
}

module.exports = {
  lerContrato,
  sincronizar,
  getStatusSincronizacao,
  iniciarSincronizacaoAutomatica,
};
