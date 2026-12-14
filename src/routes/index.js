const { Router } = require("express");
const agendaRoutes = require("./agendaRoutes");
const authRoutes = require("./authRoutes");
const cadastroRoutes = require("./cadastroRoutes");
const cotacoesRoutes = require("./cotacoesRoutes");
const dashboardRoutes = require("./dashboardRoutes");
const movimentacaoRoutes = require("./movimentacaoRoutes");
const integracaoRoutes = require("./integracaoRoutes");
const machinePayRoutes = require("./machinePayRoutes");
const machinePayController = require("../controllers/machinePayController");
const relatoriosRoutes = require("./relatoriosRoutes");
const fornecedoresRoutes = require("./fornecedoresRoutes");
const selfMachineRoutes = require("./selfMachineRoutes");
const sumupContasRoutes = require("./sumupContasRoutes");
const usuarioRoutes = require("./usuarioRoutes");
const { authenticate } = require("../middlewares/authMiddleware");

const router = Router();

router.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

router.use("/auth", authRoutes);
// Avisos da SumUp (sem login: autenticados pelo token secreto na URL).
router.post("/webhooks/sumup/:token", machinePayController.webhookSumup);
router.use(authenticate);

router.use("/usuarios", usuarioRoutes);
router.use("/movimentacoes", movimentacaoRoutes);
router.use("/dashboards", dashboardRoutes);
router.use("/relatorios", relatoriosRoutes);
router.use("/agenda", agendaRoutes);
router.use("/cadastros", cadastroRoutes);
router.use("/integracao", integracaoRoutes);
router.use("/fornecedores", fornecedoresRoutes);
router.use("/selfmachine", selfMachineRoutes);
// Machine Pay, CompactPay, MachineCoin e cobranca SelfMachine: mesmas rotas, separadas pelo produto.
router.use("/machinepay", (req, _res, next) => { req.produto = "MACHINEPAY"; next(); }, machinePayRoutes);
router.use("/compactpay", (req, _res, next) => { req.produto = "COMPACTPAY"; next(); }, machinePayRoutes);
router.use("/machinecoin", (req, _res, next) => { req.produto = "MACHINECOIN"; next(); }, machinePayRoutes);
router.use("/selfmachine-cobranca", (req, _res, next) => { req.produto = "SELFMACHINE"; next(); }, machinePayRoutes);
router.use("/cotacoes", cotacoesRoutes);
router.use("/sumup-contas", sumupContasRoutes);

module.exports = router;
