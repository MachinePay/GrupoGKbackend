const machinePayService = require("../services/machinePayService");
const machinePayPainelService = require("../services/machinePayPainelService");
const compactpayService = require("../services/compactpayService");
const selfMachineCobrancaService = require("../services/selfMachineCobrancaService");
const sumupService = require("../services/sumupService");
const whatsappService = require("../services/whatsappService");

/**
 * Cria handler Express padrao para o service.
 * @param {(req: import("express").Request) => Promise<unknown>} fn
 * @param {number} status
 */
/**
 * Sincronizador de cada produto: CompactPay pelo endpoint de mensalidades,
 * SelfMachine pelos contratos SaaS, Machine Pay e MachineCoin pelo painel.
 * @param {string} produto
 */
function sincronizadorDo(produto) {
  if (produto === "COMPACTPAY") {
    return {
      status: () => compactpayService.getStatusSincronizacao(),
      rodar: () => compactpayService.sincronizar({ origem: "manual" }),
    };
  }
  if (produto === "SELFMACHINE") {
    return {
      status: () => selfMachineCobrancaService.getStatusSincronizacao(),
      rodar: () => selfMachineCobrancaService.sincronizar({ origem: "manual" }),
    };
  }
  const painel = produto === "MACHINECOIN" ? machinePayPainelService.machineCoin : machinePayPainelService;
  return {
    status: () => painel.getStatusSincronizacao(),
    rodar: () => painel.sincronizarPainel({ origem: "manual" }),
  };
}

function handler(fn, status = 200) {
  return async (req, res, next) => {
    try {
      const data = await fn(req);
      if (data === undefined) {
        res.status(204).send();
        return;
      }
      res.status(status).json(data);
    } catch (error) {
      next(error);
    }
  };
}

module.exports = {
  getConfig: handler((req) => machinePayService.getConfig(req.produto)),
  updateConfig: handler((req) =>
    machinePayService.updateConfig(req.body, req.user, req.produto),
  ),
  testarIntegracao: handler(() => compactpayService.testarConexao()),
  listClientes: handler((req) => machinePayService.listClientes(req.produto)),
  createCliente: handler(
    (req) => machinePayService.createCliente(req.body, req.produto),
    201,
  ),
  updateCliente: handler((req) =>
    machinePayService.updateCliente(req.params.id, req.body, req.user),
  ),
  ajustarMaquinas: handler((req) =>
    machinePayService.ajustarMaquinas(req.params.id, req.body, req.user),
  ),
  deleteCliente: handler((req) =>
    machinePayService.deleteCliente(req.params.id),
  ),
  getHistoricoCliente: handler((req) =>
    machinePayService.getHistoricoCliente(req.params.id),
  ),
  importarClientes: handler(
    (req) => machinePayService.importarClientes(req.body?.clientes, req.produto),
    201,
  ),
  getStatusPainel: handler((req) => sincronizadorDo(req.produto).status()),
  // A leitura completa do painel leva alguns minutos: dispara em segundo
  // plano e a tela acompanha por GET /painel/status.
  sincronizarPainel: handler(async (req) => {
    const sincronizador = sincronizadorDo(req.produto);
    sincronizador
      .rodar()
      .catch((error) => console.error(`[${req.produto}] sync manual falhou:`, error.message));
    return sincronizador.status();
  }, 202),
  getCompetencia: handler((req) =>
    machinePayService.getCompetencia(req.query.competencia, req.produto),
  ),
  gerarCobrancas: handler(
    (req) =>
      machinePayService.gerarCobrancas(req.body?.competencia, {
        liberarParaAcumular: sumupService.liberarPixParaAcumular,
        produto: req.produto,
      }),
    201,
  ),
  updateCobranca: handler((req) =>
    machinePayService.updateCobranca(req.params.id, req.body),
  ),
  pagarCobranca: handler((req) =>
    machinePayService.pagarCobranca(req.params.id, req.body, req.user),
  ),
  estornarCobranca: handler((req) =>
    machinePayService.alterarStatusCobranca(req.params.id, "PENDENTE"),
  ),
  cancelarCobranca: handler((req) =>
    machinePayService.alterarStatusCobranca(req.params.id, "CANCELADO"),
  ),
  deleteCobranca: handler((req) =>
    machinePayService.deleteCobranca(req.params.id),
  ),
  getEvolucao: handler((req) =>
    machinePayService.getEvolucao(req.query.meses, req.produto),
  ),
  getConfigSumup: handler(() => sumupService.getConfig()),
  updateConfigSumup: handler((req) =>
    sumupService.updateConfig(req.body, req.user),
  ),
  testarSumup: handler((req) => sumupService.testarConexao(req.user)),
  gerarPix: handler(
    (req) => sumupService.gerarPix(req.params.id, { novo: Boolean(req.body?.novo) }),
    201,
  ),
  verificarPix: handler((req) => sumupService.verificarPix(req.params.id)),
  conferirPixPagos: handler(() => sumupService.conferirPixPendentes({ todos: true })),
  previaApagarCobrancas: handler((req) => machinePayService.previaApagarCobrancas(req.produto)),
  apagarCobrancas: handler((req) =>
    machinePayService.apagarCobrancas(req.body, {
      antesDeApagar: sumupService.desativarPixDasCobrancas,
      produto: req.produto,
    }),
  ),
  getConfigWhatsapp: handler(() => whatsappService.getConfig()),
  updateConfigWhatsapp: handler((req) =>
    whatsappService.updateConfig(req.body, req.user),
  ),
  getConexaoWhatsapp: handler(() => whatsappService.getConexao()),
  conectarWhatsapp: handler(() => whatsappService.conectar()),
  enviarWhatsapp: handler(
    (req) =>
      whatsappService.enfileirar(req.body?.ids, { reenviar: Boolean(req.body?.reenviar) }),
    202,
  ),
  getFilaWhatsapp: handler(() => whatsappService.getStatusFila()),
  cancelarFilaWhatsapp: handler(() => whatsappService.cancelarFila()),
  // Rota publica chamada pela SumUp: responde 200 logo e confere em seguida.
  webhookSumup: handler(async (req) => {
    await sumupService.receberWebhook(req.params.token, req.body);
    return { recebido: true };
  }),
};
