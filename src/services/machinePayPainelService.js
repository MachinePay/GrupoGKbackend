const prisma = require("../config/prisma");
const AppError = require("../middlewares/appError");

// Integracao com o painel Machine Pay (cyberpix): importa os clientes da
// revenda Machine Pay e o estado das maquinas de cada um. O painel nao tem
// API nem webhook, entao lemos o HTML das telas "Clientes" (usuarios.php) e
// "Dispositivos Cadastrados" (maquinas.php?acao=maquinas&usr=ID).

// O mesmo painel (cyberpix) atende a Machine Pay e a MachineCoin, cada uma no
// seu endereco e com o seu login: criarPainelService monta um sincronizador
// por produto (variaveis MACHINE_PAY_* ou MACHINE_COIN_*).
const DEFAULT_PAINEL_URL = "https://www.cyberpix.com.br/pix-adesivo-clientes/";
// Revendas importadas (nome do logo na coluna Revenda, sem acento/caixa) e
// clientes avulsos sem revenda no painel, pelo ID do cliente. Sobrescreva com
// MACHINE_PAY_REVENDAS / MACHINE_PAY_CLIENTES_EXTRAS (separados por virgula).
// Quem nao paga mensalidade fica no cadastro marcado como "sem mensalidade".
const REVENDAS_PADRAO = ["machine pay", "clube kids", "star toys"];
const CLIENTES_EXTRAS_PADRAO = [
  "8608594957041174", // Raquel Nazareth De Moura
  "1978392500848855", // Toyland
];

function listaDoEnv(nome, padrao) {
  const valor = process.env[nome];
  return valor ? valor.split(",").map((item) => item.trim()).filter(Boolean) : padrao;
}
// Avisos de maquina ON sem venda: 30+ dias (vendeu entre 30 e 60 dias atras)
// e 60+ dias (nenhuma venda em todo o periodo que o painel guarda, ~60 dias).
const DIAS_SEM_VENDA_INATIVA = 30;
const DIAS_HISTORICO_PAINEL = 60;
const CONCORRENCIA = 6;
const FUSO_HORARIO = "America/Sao_Paulo";

/**
 * Monta o sincronizador de um painel cyberpix.
 * @param {{ produto: string, chave: string, nome: string, prefixo: string,
 *   urlVars: string[], urlPadrao?: string|null, revendasPadrao?: string[],
 *   extrasPadrao?: string[] }} cfg
 */
function criarPainelService(cfg) {
  const env = (nome) => process.env[`${cfg.prefixo}_${nome}`];

  /**
   * Indica se as credenciais do painel estao configuradas.
   * @returns {boolean}
   */
  function painelConfigurado() {
    return Boolean(env("LOGIN") && env("PASSWORD") && urlConfigurada());
  }

  function urlConfigurada() {
    return (cfg.urlVars.map((nome) => process.env[nome]).find(Boolean) || cfg.urlPadrao || "")
      .replace(/[#?].*$/, "");
  }

  function baseUrl() {
    const url = urlConfigurada();
    return url.endsWith("/") ? url : `${url}/`;
  }

  const base64 = (valor) => Buffer.from(String(valor), "utf8").toString("base64");

  function extrairCookies(response) {
    const valores =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie")].filter(Boolean);
    return valores.map((cookie) => cookie.split(";")[0]);
  }

  /**
   * Faz login no painel e devolve o header Cookie da sessao.
   * @returns {Promise<string>}
   */
  async function login() {
    if (!painelConfigurado()) {
      throw new AppError(
        `Configure ${cfg.prefixo}_LOGIN e ${cfg.prefixo}_PASSWORD para integrar com o painel ${cfg.nome}.`,
        500,
      );
    }

    const inicial = await fetch(baseUrl(), { redirect: "manual" });
    const cookies = new Map(
      extrairCookies(inicial).map((c) => [c.split("=")[0], c]),
    );

    const url = new URL("index.php", baseUrl());
    url.searchParams.set("acao", "login");
    url.searchParams.set("usr", base64(env("LOGIN")));
    url.searchParams.set("snh", base64(env("PASSWORD")));

    const response = await fetch(url, {
      headers: {
        Cookie: [...cookies.values()].join("; "),
        Referer: baseUrl(),
        "X-Requested-With": "XMLHttpRequest",
      },
      redirect: "manual",
    });
    for (const cookie of extrairCookies(response)) {
      cookies.set(cookie.split("=")[0], cookie);
    }
    const body = await response.text();

    if (!response.ok || /senha|login incorreto|acesso negado/i.test(body)) {
      throw new AppError(`Falha ao autenticar no painel ${cfg.nome}.`, 502);
    }

    return [...cookies.values()].join("; ");
  }

  async function buscarPagina(cookie, caminho) {
    const response = await fetch(`${baseUrl()}${caminho}`, {
      headers: {
        Cookie: cookie,
        Referer: baseUrl(),
        "X-Requested-With": "XMLHttpRequest",
      },
    });

    if (!response.ok) {
      throw new AppError(
        `Painel ${cfg.nome} respondeu ${response.status} em ${caminho}.`,
        502,
      );
    }

    return response.text();
  }

  const limparHtml = (html) =>
    String(html || "")
      .replace(/<ul[\s\S]*?<\/ul>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\s+/g, " ")
      .trim();

  const normalizar = (texto) =>
    String(texto || "")
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .trim();

  /**
   * Le a tela "Clientes" (usuarios.php). Cada linha tem o ID do cliente
   * (copiarDadosCadastro), o nome, o WhatsApp e o logo da revenda.
   * @param {string} html
   * @returns {Array<{ usrId: string, nome: string, telefone: string|null, revenda: string|null }>}
   */
  function parsearClientes(html) {
    const clientes = new Map();

    for (const linha of String(html).split(/<tr[\s>]/i).slice(1)) {
      const usrId = linha.match(/copiarDadosCadastro\((\d+)\)/)?.[1];
      if (!usrId || clientes.has(usrId)) continue;

      const nome = linha.match(
        /cliente-empresa\.png[^>]*>\s*<strong>([\s\S]*?)<\/strong>/,
      )?.[1];
      // Celula da revenda: <div margin-bottom:10px><img alt="Nome da revenda">
      // (o tamanho do logo muda de uma revenda para outra).
      const revenda = linha.match(
        /<div style="margin-bottom: ?10px;?">\s*<img src="[^"]+" alt="([^"]+)"/,
      )?.[1];
      const telefone = linha.match(/wa\.me\/(\d+)/)?.[1] || null;

      clientes.set(usrId, {
        usrId,
        nome: limparHtml(nome) || `Cliente ${usrId}`,
        telefone: telefone ? telefone.replace(/^55(?=\d{10,11}$)/, "") : null,
        revenda: revenda || null,
      });
    }

    return [...clientes.values()];
  }

  /**
   * Data de hoje (AAAA-MM-DD) no fuso de Brasilia.
   * @param {Date} data
   * @returns {string}
   */
  function diaBrasil(data = new Date()) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: FUSO_HORARIO,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(data);
  }

  function dataBrasilia(dia, hora) {
    return new Date(`${dia}T${hora}:00-03:00`);
  }

  /**
   * Ultima venda de uma maquina a partir dos blocos "Hoje", "Ontem" e "Ant."
   * (este ultimo traz dd/mm sem o ano).
   * @param {string} texto
   * @param {Date} agora
   * @returns {Date|null}
   */
  function calcularUltimaVenda(texto, agora = new Date()) {
    const hoje = diaBrasil(agora);
    const vendaHoje =
      texto.match(/Hoje R\$\s*[\d.,]+\s+(\d{2}:\d{2})/) ||
      texto.match(/Vendeu Hoje:\s*R\$\s*[\d.,]+\s*\((\d{1,2}:\d{2})\)/);
    if (vendaHoje) return dataBrasilia(hoje, vendaHoje[1]);

    const vendaOntem = texto.match(/Ontem R\$\s*[\d.,]+\s+(\d{2}:\d{2})/);
    if (vendaOntem) {
      return dataBrasilia(diaBrasil(new Date(agora - 86400000)), vendaOntem[1]);
    }

    const anterior =
      texto.match(/Ant\. R\$\s*[\d.,]+\s+(\d{2})\/(\d{2})\s+(\d{2}:\d{2})/) ||
      texto.match(/Venda Antiga:\s*R\$\s*[\d.,]+\s*\((\d{2})\/(\d{2})\s+(\d{2}:\d{2})\)/);
    if (!anterior) return null;

    const [, dia, mes, hora] = anterior;
    let ano = Number(hoje.slice(0, 4));
    if (`${mes}-${dia}` > hoje.slice(5)) ano -= 1;
    return dataBrasilia(`${ano}-${mes}-${dia}`, hora);
  }

  /**
   * Le a tela "Dispositivos Cadastrados" de um cliente. A chave ON/OFF de cada
   * maquina e o checkbox do block_maq ("Bloquear / Desbloquear"): marcado = ON.
   * A celula de opcoes ("td_ops acao") aparece uma vez por maquina.
   * @param {string} html
   * @param {Date} agora
   * @returns {Array<object>}
   */
  function parsearMaquinas(html, agora = new Date()) {
    const maquinas = new Map();

    for (const linha of String(html).split(/class="td_ops acao"/).slice(1)) {
      const posId = linha.match(/Caixa:\s*(\d+)/)?.[1];
      if (!posId || maquinas.has(posId)) continue;

      const chave = linha.match(
        /class="switch"[^>]*>\s*<input type="checkbox"(\s+checked)?/,
      );
      const ligada = chave ? Boolean(chave[1]) : true;
      const indicador = linha.match(/class="fa fa-[\w-]+ maq_(on|off)\b/)?.[1];
      const celulaPonto = linha.match(
        /<td[^>]*onclick="stats\(\d+\);?"[^>]*>([\s\S]*?)<img[^>]*cliente-empresa\.png/,
      );
      const ultimaVendaEm = calcularUltimaVenda(limparHtml(linha), agora);

      maquinas.set(posId, {
        posId,
        idPainel: linha.match(/mnu_op_maq\((\d+)/)?.[1] || null,
        donoUsrId:
          linha.match(/mnu_op_maq\(\d+\s*,\s*(\d+)\)/)?.[1] ||
          linha.match(/mostrar_mp\('[^']*'\s*,\s*(\d+)\s*\)/)?.[1] ||
          linha.match(/[?&]usr=(\d{6,})/)?.[1] ||
          null,
        donoNome: limparHtml(linha.match(/cliente-empresa\.png[^>]*>\s*([^<]+?)\s*</)?.[1]) || null,
        nome: celulaPonto
          ? limparHtml(celulaPonto[1]).replace(/^Híbrido\s*/i, "").slice(0, 255) || null
          : null,
        ligada,
        online: indicador ? indicador === "on" : null,
        ...classificarVendas(ligada, ultimaVendaEm, agora),
      });
    }

    return [...maquinas.values()];
  }

  /**
   * inativa = ON sem venda nos ultimos 30 dias; inativa60 = ON sem venda em
   * todo o historico do painel (sem data de ultima venda).
   * @param {boolean} ligada
   * @param {Date|null} ultimaVendaEm
   * @param {Date} agora
   * @returns {{ ultimaVendaEm: Date|null, inativa: boolean, inativa60: boolean }}
   */
  function classificarVendas(ligada, ultimaVendaEm, agora) {
    const limite = new Date(agora - DIAS_SEM_VENDA_INATIVA * 86400000);
    const limite60 = new Date(agora - DIAS_HISTORICO_PAINEL * 86400000);
    return {
      ultimaVendaEm,
      inativa: ligada && (!ultimaVendaEm || ultimaVendaEm < limite),
      inativa60: ligada && (!ultimaVendaEm || ultimaVendaEm < limite60),
    };
  }

  /**
   * A listagem so mostra "Sem vendas recentes" sem dizer a janela; o extrato
   * do caixa (acao=stats) dos ultimos 60 dias (tudo o que o painel guarda,
   * inclusive vendas ja recolhidas no fechamento) confirma. Devolve a data da
   * venda mais recente do periodo ou null.
   * @param {string} cookie
   * @param {string} posId
   * @param {Date} agora
   * @returns {Promise<Date|null>}
   */
  async function buscarUltimaVendaNoExtrato(cookie, posId, agora) {
    const inicio = diaBrasil(new Date(agora - DIAS_HISTORICO_PAINEL * 86400000));
    const fim = `${diaBrasil(agora)}T23:59`;
    const html = await buscarPagina(
      cookie,
      `maquinas.php?acao=stats&posid=${encodeURIComponent(posId)}` +
        `&dataini=${encodeURIComponent(base64(inicio))}` +
        `&datafim=${encodeURIComponent(base64(fim))}&chave=`,
    );

    const datas = [...html.matchAll(/✅\s*(\d{2})\/(\d{2})\/(\d{4})-(\d{2}:\d{2})/gu)]
      .map(([, dia, mes, ano, hora]) => dataBrasilia(`${ano}-${mes}-${dia}`, hora))
      .filter((data) => !Number.isNaN(data.getTime()));

    return datas.length ? new Date(Math.max(...datas)) : null;
  }

  async function emLotes(itens, tamanho, fn) {
    const resultados = new Array(itens.length);
    let proximo = 0;

    async function trabalhador() {
      while (proximo < itens.length) {
        const indice = proximo;
        proximo += 1;
        try {
          resultados[indice] = { ok: true, valor: await fn(itens[indice]) };
        } catch (error) {
          resultados[indice] = { ok: false, erro: error.message };
        }
      }
    }

    await Promise.all(Array.from({ length: tamanho }, trabalhador));
    return resultados;
  }

  /**
   * Le o painel inteiro: clientes das revendas importadas (e os avulsos) e as
   * maquinas de cada um.
   * @returns {Promise<{ clientes: Array<object>, ignorados: number, falhas: Array<object> }>}
   */
  async function lerPainel({ verificarVendas = true } = {}) {
    const cookie = await login();
    const todos = parsearClientes(await buscarPagina(cookie, "usuarios.php"));

    if (!todos.length && !cfg.lerContaPropria) {
      throw new AppError(
        `Nenhum cliente encontrado no painel ${cfg.nome} (sessao expirada ou layout mudou).`,
        502,
      );
    }

    // Sem lista de revendas (MachineCoin), todos os clientes do painel entram.
    const listaRevendas = listaDoEnv(`${cfg.prefixo}_REVENDAS`, cfg.revendasPadrao);
    const revendas = new Set(listaRevendas.map(normalizar));
    const extras = new Set(listaDoEnv(`${cfg.prefixo}_CLIENTES_EXTRAS`, cfg.extrasPadrao));
    const daRevenda = listaRevendas.length
      ? todos.filter(
          (cliente) => revendas.has(normalizar(cliente.revenda)) || extras.has(cliente.usrId),
        )
      : todos;
    const agora = new Date();
    const leituras = await emLotes(daRevenda, CONCORRENCIA, async (cliente) => {
      const html = await buscarPagina(
        cookie,
        `maquinas.php?acao=maquinas&usr=${encodeURIComponent(cliente.usrId)}`,
      );
      return parsearMaquinas(html, agora);
    });

    const clientes = [];
    const falhas = [];
    daRevenda.forEach((cliente, indice) => {
      const leitura = leituras[indice];
      if (leitura.ok) {
        clientes.push({ ...cliente, maquinas: leitura.valor });
      } else {
        falhas.push({ usrId: cliente.usrId, nome: cliente.nome, erro: leitura.erro });
        clientes.push({ ...cliente, maquinas: null });
      }
    });

    // MachineCoin (como a IA Central): a tela de clientes pode nao listar todos;
    // as maquinas da propria conta trazem o usr e o nome do dono de cada uma.
    let leitura = null;
    if (cfg.lerContaPropria) {
      const propria = parsearMaquinas(await buscarPagina(cookie, "maquinas.php?acao=maquinas"), agora);
      const porUsr = new Map(clientes.map((c) => [c.usrId, c]));
      let semDono = 0;
      for (const maquina of propria) {
        if (!maquina.donoUsrId) { semDono += 1; continue; }
        let cliente = porUsr.get(maquina.donoUsrId);
        if (!cliente) {
          cliente = {
            usrId: maquina.donoUsrId,
            nome: maquina.donoNome || `Cliente ${maquina.donoUsrId}`,
            telefone: null,
            revenda: null,
            maquinas: [],
          };
          porUsr.set(cliente.usrId, cliente);
          clientes.push(cliente);
        }
        if (!cliente.maquinas) cliente.maquinas = [];
        if (!cliente.maquinas.some((m) => m.posId === maquina.posId)) cliente.maquinas.push(maquina);
      }
      // A tela de clientes da MachineCoin lista a base inteira do cyberpix (inclusive
      // clientes da Machine Pay): so e cliente MachineCoin quem tem maquina la.
      // Falha ao ler as maquinas (null) fica, para nao apagar quem ja e cliente.
      const antes = clientes.length;
      for (let i = clientes.length - 1; i >= 0; i -= 1) {
        if (Array.isArray(clientes[i].maquinas) && !clientes[i].maquinas.length) clientes.splice(i, 1);
      }
      leitura = {
        telaClientes: todos.length,
        maquinasConta: propria.length,
        semDono,
        semMaquina: antes - clientes.length,
      };
      console.log(
        `[${cfg.chave}] painel: ${todos.length} clientes em usuarios.php, ` +
          `${propria.length} maquinas na conta (${semDono} sem dono), ` +
          `${leitura.semMaquina} sem maquina ignorados, ${clientes.length} clientes no total`,
      );
      if (!clientes.length) {
        throw new AppError(`Nenhum cliente ou maquina encontrado no painel ${cfg.nome}.`, 502);
      }
    }

    if (verificarVendas) {
      const semVendaNaListagem = clientes
        .flatMap((c) => c.maquinas || [])
        .filter((m) => m.ligada && !m.ultimaVendaEm);
      const extratos = await emLotes(semVendaNaListagem, CONCORRENCIA, (maquina) =>
        buscarUltimaVendaNoExtrato(cookie, maquina.posId, agora),
      );
      semVendaNaListagem.forEach((maquina, indice) => {
        const extrato = extratos[indice];
        if (extrato.ok && extrato.valor) {
          Object.assign(maquina, classificarVendas(maquina.ligada, extrato.valor, agora));
        } else if (!extrato.ok) {
          falhas.push({ posId: maquina.posId, erro: extrato.erro });
        }
      });
    }

    return { clientes, ignorados: todos.length - daRevenda.length, falhas, leitura };
  }

  function contarMaquinas(maquinas) {
    const ligadas = maquinas.filter((m) => m.ligada);
    return {
      ligadas: ligadas.length,
      off: maquinas.length - ligadas.length,
      onInativas: ligadas.filter((m) => m.inativa).length,
      onInativas60: ligadas.filter((m) => m.inativa60).length,
    };
  }

  /**
   * Sem verificarVendas (sincronizacao rapida), maquinas ja conhecidas mantem a
   * ultima venda/inativa da ultima verificacao completa; so a chave ON/OFF muda.
   */
  function mesclarVendas(maquinas, anteriores, verificarVendas) {
    if (verificarVendas) return maquinas;

    return maquinas.map((maquina) => {
      const anterior = anteriores.get(maquina.posId);
      if (!anterior) return maquina;
      return {
        ...maquina,
        ultimaVendaEm: anterior.ultimaVendaEm,
        inativa: maquina.ligada && anterior.inativa,
        inativa60: maquina.ligada && anterior.inativa60,
      };
    });
  }

  /**
   * Aplica o estado do painel em um cliente: maquinas ON viram proprias (menos
   * as de plano 36 ja cadastradas), OFF viram maquinas off e as ON sem venda nos
   * ultimos 30 dias viram "on inativas". Mudancas de ON/OFF ficam no historico.
   */
  // Precos (mensalidade, plano 36, valor combinado), dia de vencimento e status
  // nunca vem do painel: sao do GK. Cliente novo entra com o padrao do banco
  // (R$ 40 por maquina) e o valor e editado depois no cadastro.
  // Nome e telefone vem do painel so no cadastro novo (ou se estiverem vazios):
  // o que for editado no GK nao e sobrescrito pela sincronizacao.
  // Mensalidade de cliente novo: a do produto (MachineCoin R$ 15) ou o padrao do banco.
  const padraoNovo = () =>
    cfg.mensalidadePadrao != null ? { valorMensalidade: cfg.mensalidadePadrao } : {};

  async function aplicarCliente(existente, cliente, agora, anteriores, verificarVendas) {
    const dadosBase = {
      nome: existente?.nome || cliente.nome,
      telefone: existente?.telefone || cliente.telefone || null,
      painelUsrId: cliente.usrId,
      painelRevenda: cliente.revenda,
    };

    if (!cliente.maquinas) {
      // Falha ao ler as maquinas: atualiza so o cadastro, sem zerar contagens.
      if (existente) {
        await prisma.machinePayCliente.update({ where: { id: existente.id }, data: dadosBase });
        return "atualizado";
      }
      await prisma.machinePayCliente.create({ data: { ...dadosBase, ...padraoNovo(), produto: cfg.produto } });
      return "criado";
    }

    const maquinas = mesclarVendas(cliente.maquinas, anteriores, verificarVendas);
    const contagem = contarMaquinas(maquinas);
    // Plano 36 e parceria sao marcados no GK: saem das ligadas e ficam como estao.
    const plano36 = existente?.maquinasPlano36 || 0;
    const parceria = existente?.maquinasParceria || 0;
    const data = {
      ...dadosBase,
      maquinasProprias: Math.max(0, contagem.ligadas - plano36 - parceria),
      maquinasOff: contagem.off,
      maquinasOnInativas: contagem.onInativas,
      maquinasOnInativas60: contagem.onInativas60,
      painelSincronizadoEm: agora,
    };

    const registro = existente
      ? { id: existente.id }
      : await prisma.machinePayCliente.create({
          data: { ...data, ...padraoNovo(), produto: cfg.produto },
          select: { id: true },
        });

    const ajustes = existente
      ? [
          ["PROPRIA", "maquinasProprias"],
          ["OFF", "maquinasOff"],
        ]
          .filter(([, campo]) => data[campo] !== existente[campo])
          .map(([tipo, campo]) => ({
            clienteId: existente.id,
            tipo,
            quantidade: data[campo] - existente[campo],
            motivo: `Sincronizacao com o painel ${cfg.nome} (ON/OFF)`,
            usuario: `painel-${cfg.chave}`,
          }))
      : [];

    await prisma.$transaction([
      ...(existente
        ? [prisma.machinePayCliente.update({ where: { id: existente.id }, data })]
        : []),
      prisma.machinePayAjusteMaquina.createMany({ data: ajustes }),
      // Remove tambem posIds que estavam em outro cliente (maquina transferida).
      prisma.machinePayMaquina.deleteMany({
        where: {
          OR: [
            { clienteId: registro.id },
            { posId: { in: maquinas.map((m) => m.posId) } },
          ],
        },
      }),
      prisma.machinePayMaquina.createMany({
        data: maquinas.map(({ donoUsrId, donoNome, ...m }) => ({ ...m, clienteId: registro.id })),
      }),
    ]);

    return existente ? "atualizado" : "criado";
  }

  let sincronizacaoEmAndamento = null;
  let andamentoVerificaVendas = false;
  let ultimaSincronizacao = null;
  let ultimaVerificacaoVendas = null;

  /**
   * Sincroniza os clientes do GK com o painel: cria os clientes novos da
   * revenda Machine Pay, atualiza maquinas ON/OFF/ON inativas e remove os
   * clientes que sairam do painel (ou da revenda). Quem tem pagamento lancado
   * no caixa e inativado em vez de apagado.
   * @param {{ origem?: string, verificarVendas?: boolean }} opcoes
   * @returns {Promise<object>}
   */
  function sincronizarPainel(opcoes = {}) {
    const verificarVendas = opcoes.verificarVendas !== false;

    // Pedido completo durante uma rapida: espera a atual e roda a completa.
    if (sincronizacaoEmAndamento && verificarVendas && !andamentoVerificaVendas) {
      return sincronizacaoEmAndamento
        .catch(() => {})
        .then(() => sincronizarPainel(opcoes));
    }

    if (!sincronizacaoEmAndamento) {
      andamentoVerificaVendas = verificarVendas;
      sincronizacaoEmAndamento = executarSincronizacao({ ...opcoes, verificarVendas })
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

  async function executarSincronizacao({ origem = "manual", verificarVendas = true } = {}) {
    const inicio = Date.now();
    const agora = new Date();
    const { clientes, ignorados, falhas, leitura } = await lerPainel({ verificarVendas });

    const [existentes, maquinasAnteriores] = await Promise.all([
      prisma.machinePayCliente.findMany({
        where: { painelUsrId: { not: null }, produto: cfg.produto },
      }),
      prisma.machinePayMaquina.findMany({
        where: { cliente: { produto: cfg.produto } },
        select: { posId: true, ultimaVendaEm: true, inativa: true, inativa60: true },
      }),
    ]);
    const porUsr = new Map(existentes.map((c) => [c.painelUsrId, c]));
    const anteriores = new Map(maquinasAnteriores.map((m) => [m.posId, m]));
    const resumo = { criados: 0, atualizados: 0, removidos: 0, inativados: 0 };

    for (const cliente of clientes) {
      const tipo = await aplicarCliente(
        porUsr.get(cliente.usrId),
        cliente,
        agora,
        anteriores,
        verificarVendas,
      );
      resumo[tipo === "criado" ? "criados" : "atualizados"] += 1;
    }

    const noPainel = new Set(clientes.map((c) => c.usrId));
    for (const existente of existentes) {
      if (noPainel.has(existente.painelUsrId)) continue;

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

    const maquinas = await prisma.machinePayMaquina.findMany({
      where: { cliente: { produto: cfg.produto } },
      select: { ligada: true, inativa: true, inativa60: true },
    });
    if (verificarVendas) ultimaVerificacaoVendas = agora;
    return {
      ok: true,
      em: agora,
      origem,
      verificouVendas: verificarVendas,
      duracaoSegundos: Math.round((Date.now() - inicio) / 1000),
      clientesMachinePay: clientes.length,
      clientesOutrasRevendas: ignorados,
      leitura,
      ...resumo,
      maquinas: {
        total: maquinas.length,
        ...contarMaquinas(maquinas),
      },
      falhas,
    };
  }

  /**
   * Situacao da integracao (para a tela).
   * @returns {object}
   */
  function getStatusSincronizacao() {
    return {
      configurado: painelConfigurado(),
      emAndamento: Boolean(sincronizacaoEmAndamento),
      intervaloMinutos: intervaloMinutos(),
      horaVerificacaoVendas: HORA_VERIFICACAO_VENDAS,
      ultimaVerificacaoVendas,
      ultima: ultimaSincronizacao,
    };
  }

  // Verificacao completa (vendas dos ultimos 30 dias) todo dia ao meio-dia.
  const HORA_VERIFICACAO_VENDAS = 12;

  function intervaloMinutos() {
    return Math.max(5, Number(env("SYNC_INTERVAL_MIN")) || 15);
  }

  function horaBrasil(data = new Date()) {
    return Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: FUSO_HORARIO,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(data),
    );
  }

  /**
   * Agenda as sincronizacoes automaticas: a rapida (clientes novos/excluidos e
   * ON/OFF) a cada <PREFIXO>_SYNC_INTERVAL_MIN minutos (0 desliga) e a
   * completa, que recalcula as maquinas ON inativas, todo dia ao meio-dia.
   */
  function iniciarSincronizacaoAutomatica() {
    if (!painelConfigurado()) {
      return;
    }

    const rodar = (verificarVendas) =>
      sincronizarPainel({ origem: "automatica", verificarVendas })
        .then((r) =>
          console.log(
            `[${cfg.chave}] sync ${verificarVendas ? "completa" : "rapida"}: ${r.criados} novos, ${r.atualizados} atualizados, ${r.removidos} removidos (${r.duracaoSegundos}s)`,
          ),
        )
        .catch((error) => console.error(`[${cfg.chave}] sync falhou:`, error.message));

    if (env("SYNC_INTERVAL_MIN") !== "0") {
      setTimeout(() => rodar(false), 60 * 1000);
      setInterval(() => rodar(false), intervaloMinutos() * 60 * 1000);
    }

    // Confere a cada minuto; se o servidor estava fora ao meio-dia, roda assim que voltar.
    setInterval(() => {
      const feitaHoje =
        ultimaVerificacaoVendas && diaBrasil(ultimaVerificacaoVendas) === diaBrasil();
      if (!feitaHoje && horaBrasil() >= HORA_VERIFICACAO_VENDAS && !sincronizacaoEmAndamento) {
        rodar(true);
      }
    }, 60 * 1000);
  }

  return {
    painelConfigurado,
    lerPainel,
    sincronizarPainel,
    getStatusSincronizacao,
    iniciarSincronizacaoAutomatica,
  };
}

// Machine Pay: revendas Machine Pay, Clube Kids e Star Toys do painel cyberpix.
const machinePay = criarPainelService({
  produto: "MACHINEPAY",
  chave: "machinepay",
  nome: "Machine Pay",
  prefixo: "MACHINE_PAY",
  urlVars: ["MACHINE_PAY_PAINEL_URL"],
  urlPadrao: DEFAULT_PAINEL_URL,
  revendasPadrao: REVENDAS_PADRAO,
  extrasPadrao: CLIENTES_EXTRAS_PADRAO,
});

// MachineCoin: painel proprio, com as mesmas variaveis da IA Central
// (MACHINE_COIN_LOGIN_URL, MACHINE_COIN_LOGIN e MACHINE_COIN_PASSWORD).
const machineCoin = criarPainelService({
  produto: "MACHINECOIN",
  chave: "machinecoin",
  nome: "MachineCoin",
  prefixo: "MACHINE_COIN",
  urlVars: ["MACHINE_COIN_PAINEL_URL", "MACHINE_COIN_LOGIN_URL"],
  urlPadrao: null,
  mensalidadePadrao: 15,
  lerContaPropria: true,
  revendasPadrao: [],
  extrasPadrao: [],
});

module.exports = {
  ...machinePay,
  machineCoin,
  criarPainelService,
};
