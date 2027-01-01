require("dotenv").config();

const bcrypt = require("bcrypt");
const express = require("express");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");
const multer = require("multer");
const crypto = require("crypto");

const app = express();

const origensPermitidas = [
  "http://localhost:5173",
  "https://trabalhadorlivre.vercel.app",
  process.env.FRONTEND_URL,
]
  .filter(Boolean)
  .map((u) => u.replace(/\/+$/, ""));

const corsOptions = {
  origin(origin, callback) {
    if (!origin || origensPermitidas.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Origem não permitida pelo CORS."));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-admin-id"],
  credentials: true,
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ------------------------------------------------------------------
// CONFIGURAÇÃO DO SUPABASE E UPLOAD (MULTER)
// ------------------------------------------------------------------
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = createClient(supabaseUrl, supabaseServiceKey);

const BUCKET_RELEASES = process.env.SUPABASE_RELEASES_BUCKET || "app-releases";
const PUBLIC_DOWNLOAD_BASE_URL = String(
  process.env.PUBLIC_DOWNLOAD_BASE_URL ||
    process.env.FRONTEND_URL ||
    "https://trabalhadorlivre.vercel.app"
).replace(/\/+$/, "");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }, // 200 MB para APKs
});

// ------------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------------
function gerarCodigoRecuperacao() {
  return String(crypto.randomInt(100000, 999999));
}

function hashCodigoRecuperacao(codigo) {
  const segredo = process.env.SESSION_SECRET || supabaseServiceKey || "tl-reset";
  return crypto
    .createHmac("sha256", segredo)
    .update(String(codigo).trim())
    .digest("hex");
}

function senhaAtendePolitica(senha) {
  if (typeof senha !== "string") return false;
  return senha.length >= 6 && /[A-Z]/.test(senha) && /[a-z]/.test(senha);
}

function sanitizarVersaoArquivo(versionName) {
  return String(versionName || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "");
}

function montarUrlDownloadMascarada(versionName) {
  const limpa = sanitizarVersaoArquivo(versionName);
  if (!limpa) return `${PUBLIC_DOWNLOAD_BASE_URL}/download/trabalhador-livre.apk`;
  return `${PUBLIC_DOWNLOAD_BASE_URL}/download/trabalhador-livre-v${limpa}.apk`;
}

async function enviarEmailBrevo({ to, subject, html }) {
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "api-key": process.env.BREVO_API_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sender: {
        name: "Trabalhador Livre",
        email: process.env.BREVO_USER,
      },
      to: [{ email: to }],
      subject: subject,
      htmlContent: html,
    }),
  });

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(errorData.message || "Erro ao enviar e-mail via Brevo API");
  }

  return response.json();
}

function extrairCaminhoBucket(urlFoto, bucket = "profissionais") {
  if (!urlFoto) return null;
  try {
    const partes = urlFoto.split(`/storage/v1/object/public/${bucket}/`);
    return partes.length > 1 ? decodeURIComponent(partes[1]) : null;
  } catch (e) {
    return null;
  }
}

function extrairCaminhoStorage(urlCompleta, bucket = "anuncios") {
  if (!urlCompleta || !urlCompleta.includes(bucket)) return null;
  const partes = urlCompleta.split(`${bucket}/`);
  return partes.length > 1 ? decodeURIComponent(partes[1]) : null;
}

async function uploadParaStorage(file, bucket, pasta = "") {
  const ext = file.originalname.split(".").pop();
  const nomeLimpo = file.originalname
    .replace(/\.[^/.]+$/, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9-_]/g, "");
  const fileName = `${Date.now()}-${nomeLimpo}.${ext}`;
  const filePath = pasta ? `${pasta}/${fileName}` : fileName;

  const { error: uploadError } = await supabase.storage
    .from(bucket)
    .upload(filePath, file.buffer, {
      contentType: file.mimetype,
      upsert: true,
    });

  if (uploadError) throw uploadError;

  const { data: publicUrlData } = supabase.storage
    .from(bucket)
    .getPublicUrl(filePath);

  return publicUrlData.publicUrl;
}

function criarTokenSessao(profissionalId) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: String(profissionalId),
      exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    })
  ).toString("base64url");
  const assinatura = crypto
    .createHmac("sha256", process.env.SESSION_SECRET || supabaseServiceKey)
    .update(payload)
    .digest("base64url");

  return `${payload}.${assinatura}`;
}

async function obterUsuarioAutenticado(req) {
  const authorization = req.headers.authorization || "";
  const correspondencia = authorization.match(/^Bearer\s+([^\s]+)$/i);
  if (!correspondencia) return null;

  try {
    const [payload, assinatura] = correspondencia[1].split(".");
    if (!payload || !assinatura) return null;

    const assinaturaEsperada = crypto
      .createHmac("sha256", process.env.SESSION_SECRET || supabaseServiceKey)
      .update(payload)
      .digest();
    const assinaturaRecebida = Buffer.from(assinatura, "base64url");
    if (
      assinaturaRecebida.length !== assinaturaEsperada.length ||
      !crypto.timingSafeEqual(assinaturaRecebida, assinaturaEsperada)
    ) {
      return null;
    }

    const dados = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!dados.sub || dados.exp <= Math.floor(Date.now() / 1000)) return null;

    const { data: usuario, error } = await supabase
      .from("profissionais")
      .select("id, role, excluido, bloqueado")
      .eq("id", dados.sub)
      .maybeSingle();

    if (error || !usuario || usuario.excluido || usuario.bloqueado) return null;
    return usuario;
  } catch (error) {
    return null;
  }
}

function parseBoolean(valor, padrao = false) {
  if (typeof valor === "boolean") return valor;
  if (typeof valor === "string") {
    const limpo = valor.trim().toLowerCase();
    if (limpo === "true" || limpo === "1" || limpo === "sim") return true;
    if (limpo === "false" || limpo === "0" || limpo === "nao" || limpo === "não")
      return false;
  }
  return padrao;
}

async function carregarEstadoVersoes() {
  const [{ data: versoes, error: errVersoes }, { data: config, error: errConfig }] =
    await Promise.all([
      supabase
        .from("app_versoes")
        .select("*")
        .order("version_code", { ascending: false }),
      supabase
        .from("app_config")
        .select(
          "id, latest_version_code, latest_version_name, download_disponivel, updated_at, updated_by"
        )
        .eq("id", 1)
        .maybeSingle(),
    ]);

  if (errVersoes) throw errVersoes;
  if (errConfig) throw errConfig;

  const lista = (versoes || []).map((v) => ({
    ...v,
    download_url: montarUrlDownloadMascarada(v.version_name),
  }));

  const ativa =
    lista.find((v) => v.e_atual) ||
    lista.find((v) => v.download_disponivel && v.apk_url?.trim()) ||
    lista[0] ||
    null;

  const globalDisponivel = config?.download_disponivel ?? true;
  const apkUrl = String(ativa?.apk_url || "");
  const downloadDisponivel = Boolean(
    globalDisponivel && ativa?.download_disponivel && apkUrl.trim()
  );

  return {
    config: config || null,
    versoes: lista,
    ativa,
    resposta: {
      latestVersionCode: Number(ativa?.version_code ?? config?.latest_version_code) || 1,
      latestVersionName: String(
        ativa?.version_name || config?.latest_version_name || "1.0.0"
      ),
      minSupportedVersionCode: Number(ativa?.min_supported_version_code) || 1,
      apkUrl,
      downloadUrl: `${PUBLIC_DOWNLOAD_BASE_URL}/download/trabalhador-livre.apk`,
      downloadDisponivel,
      globalDownloadDisponivel: Boolean(globalDisponivel),
      tamanhoMb: ativa?.tamanho_mb ?? null,
      sha256: String(ativa?.sha256 || ""),
      titulo: String(ativa?.titulo || "Nova versão disponível"),
      mensagem: String(
        ativa?.novidades ||
          "Atualize a aplicação para continuar a usar o Trabalhador Livre."
      ),
      updatedAt: ativa?.publicado_em || config?.updated_at || null,
      historico: lista,
    },
  };
}

function resolverAlvoDownload(estado, req) {
  if (!estado.resposta.globalDownloadDisponivel) {
    return { status: 503, error: "Downloads temporariamente suspensos." };
  }

  let alvo = null;
  if (req.params.version !== undefined) {
    const versaoSolicitada = sanitizarVersaoArquivo(req.params.version);
    alvo = estado.versoes.find(
      (v) => sanitizarVersaoArquivo(v.version_name) === versaoSolicitada
    );
  } else if (req.params.versionCode !== undefined) {
    const codeParam = Number(req.params.versionCode);
    if (!Number.isInteger(codeParam) || codeParam < 1) {
      return { status: 400, error: "versionCode inválido." };
    }
    alvo = estado.versoes.find((v) => Number(v.version_code) === codeParam);
  } else {
    alvo = estado.ativa;
  }

  if (!alvo || !alvo.download_disponivel || !alvo.apk_url?.trim()) {
    return {
      status: 404,
      error: "Ficheiro APK indisponível para esta versão.",
    };
  }

  return { alvo };
}

// ------------------------------------------------------------------
// MIDDLEWARE DE AUTENTICAÇÃO DE ADMINISTRADOR
// ------------------------------------------------------------------
const verificarAdmin = async (req, res, next) => {
  try {
    const usuarioToken = await obterUsuarioAutenticado(req);
    if (usuarioToken && usuarioToken.role === "admin") {
      req.adminUsuario = usuarioToken;
      return next();
    }

    const adminId = req.headers["x-admin-id"];
    if (!adminId) {
      return res
        .status(401)
        .json({ error: "Acesso não autorizado. Credenciais de admin ausentes." });
    }

    const { data: admin, error } = await supabase
      .from("profissionais")
      .select("id, role, excluido, bloqueado")
      .eq("id", adminId)
      .maybeSingle();

    if (
      error ||
      !admin ||
      admin.excluido ||
      admin.bloqueado ||
      admin.role !== "admin"
    ) {
      return res
        .status(403)
        .json({ error: "Acesso negado. Apenas administradores têm permissão." });
    }

    req.adminUsuario = admin;
    next();
  } catch (err) {
    res
      .status(500)
      .json({ error: "Erro na verificação de permissões do administrador." });
  }
};

// ==================================================================
// ROTAS PÚBLICAS
// ==================================================================

// 0. Versão do aplicativo (fonte principal: app_versoes + flag global app_config)
app.get("/api/app/versao", async (req, res) => {
  try {
    const estado = await carregarEstadoVersoes();
    res.set("Cache-Control", "no-store");
    return res.status(200).json(estado.resposta);
  } catch (err) {
    console.error("Erro ao consultar versão do app:", err);
    return res.status(200).json({
      latestVersionCode: 1,
      latestVersionName: "1.0.0",
      minSupportedVersionCode: 1,
      apkUrl: "",
      downloadUrl: `${PUBLIC_DOWNLOAD_BASE_URL}/download/trabalhador-livre.apk`,
      downloadDisponivel: false,
      globalDownloadDisponivel: false,
      tamanhoMb: null,
      sha256: "",
      titulo: "Nova versão disponível",
      mensagem:
        "Atualize a aplicação para continuar a usar o Trabalhador Livre.",
      updatedAt: null,
      historico: [],
    });
  }
});

// 0b. Download mascarado (redirect 302 após validar disponibilidade)
app.get("/api/app/download", async (req, res) => {
  try {
    const estado = await carregarEstadoVersoes();
    const resAlvo = resolverAlvoDownload(estado, req);
    if (resAlvo.error) {
      return res.status(resAlvo.status).json({ error: resAlvo.error });
    }
    res.set("Cache-Control", "no-store");
    return res.redirect(302, resAlvo.alvo.apk_url);
  } catch (err) {
    console.error("Erro no download atual:", err);
    return res.status(500).json({ error: "Erro ao iniciar o download." });
  }
});

app.get("/api/app/download/versao/:version", async (req, res) => {
  try {
    const estado = await carregarEstadoVersoes();
    const resAlvo = resolverAlvoDownload(estado, req);
    if (resAlvo.error) {
      return res.status(resAlvo.status).json({ error: resAlvo.error });
    }
    res.set("Cache-Control", "no-store");
    return res.redirect(302, resAlvo.alvo.apk_url);
  } catch (err) {
    console.error("Erro no download por versão:", err);
    return res.status(500).json({ error: "Erro ao iniciar o download." });
  }
});

app.get("/api/app/download/:versionCode", async (req, res) => {
  try {
    const estado = await carregarEstadoVersoes();
    const resAlvo = resolverAlvoDownload(estado, req);
    if (resAlvo.error) {
      return res.status(resAlvo.status).json({ error: resAlvo.error });
    }
    res.set("Cache-Control", "no-store");
    return res.redirect(302, resAlvo.alvo.apk_url);
  } catch (err) {
    console.error("Erro no download por código:", err);
    return res.status(500).json({ error: "Erro ao iniciar o download." });
  }
});

// 1. Listar profissionais PÚBLICOS
app.get("/api/profissionais", async (req, res) => {
  try {
    const usuarioAutenticado = await obterUsuarioAutenticado(req);
    const { data: profissionais, error: errProf } = await supabase
      .from("profissionais")
      .select("*")
      .eq("role", "profissional")
      .eq("bloqueado", false)
      .or("excluido.is.null,excluido.eq.false")
      .order("destaque", { ascending: false })
      .order("status", { ascending: true })
      .order("created_at", { ascending: false });

    if (errProf) throw errProf;

    const { data: avaliacoesAprovadas, error: errAval } = await supabase
      .from("avaliacoes")
      .select("profissional, ponto")
      .eq("status", "APROVADO");

    if (errAval) throw errAval;

    const statsPorProf = {};
    (avaliacoesAprovadas || []).forEach((a) => {
      if (!statsPorProf[a.profissional]) {
        statsPorProf[a.profissional] = { soma: 0, total: 0 };
      }
      statsPorProf[a.profissional].soma += Number(a.ponto) || 0;
      statsPorProf[a.profissional].total += 1;
    });

    const resultado = (profissionais || []).map((p) => {
      const stats = statsPorProf[p.id] || { soma: 0, total: 0 };
      const media = stats.total > 0 ? stats.soma / stats.total : 0;

      const profissional = {
        ...p,
        avaliacao: Number(media.toFixed(2)),
        total_avaliacoes: stats.total,
        pontosTotais: stats.soma,
      };
      delete profissional.senha;

      if (usuarioAutenticado) return profissional;

      const { telefone, whatsapp, ...dadosPublicos } = profissional;
      return dadosPublicos;
    });

    res.json(resultado);
  } catch (error) {
    console.error("Erro ao listar profissionais públicos:", error);
    res.status(500).json({ error: error.message });
  }
});

// 1b. Buscar perfil autenticado por ID
app.get("/api/profissionais/:id", async (req, res) => {
  try {
    const usuarioAutenticado = await obterUsuarioAutenticado(req);
    if (!usuarioAutenticado) {
      return res.status(401).json({ error: "Sessão inválida ou expirada." });
    }

    const { id } = req.params;
    const ehAdmin = usuarioAutenticado.role === "admin";
    if (!ehAdmin && String(usuarioAutenticado.id) !== String(id)) {
      return res
        .status(403)
        .json({ error: "Sem permissão para aceder a este perfil." });
    }

    const { data, error } = await supabase
      .from("profissionais")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (error || !data || data.excluido) {
      return res.status(404).json({ error: "Conta não encontrada." });
    }

    delete data.senha;
    return res.status(200).json({ profissional: data });
  } catch (err) {
    console.error("Erro ao buscar perfil:", err);
    return res
      .status(500)
      .json({ error: "Erro interno ao carregar perfil." });
  }
});

// 2. Cliente envia avaliação
app.post("/api/avaliacoes", async (req, res) => {
  try {
    const { profissional, contacto, classificacao, ponto, comentario, nome, email } =
      req.body;

    if (!profissional || ponto === undefined || !classificacao || !comentario || !nome) {
      return res.status(400).json({
        error:
          "Por favor, preencha os campos obrigatórios: classificação, comentário, nome e contacto.",
      });
    }

    const { error } = await supabase.from("avaliacoes").insert([
      {
        classificacao,
        comentario,
        status: "PENDENTE",
        profissional,
        ponto,
        contacto: contacto || "Anónimo",
        nome,
        email,
      },
    ]);

    if (error) throw error;

    res.status(201).json({
      message: "Avaliação enviada com sucesso! Aguarda aprovação do Admin.",
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 3. Listar áreas
app.get("/api/areas", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("areas")
      .select("*")
      .order("nome", { ascending: true });

    if (error) throw error;
    return res.status(200).json(data);
  } catch (err) {
    console.error("Erro ao listar áreas:", err);
    return res.status(500).json({ error: "Erro ao carregar as áreas." });
  }
});

// 4. Cadastro de conta inicial
app.post("/api/profissionais", async (req, res) => {
  try {
    const { nome, telefone, paisContacto, email, senha } = req.body || {};

    if (!nome || !telefone || !email || !senha) {
      return res.status(400).json({
        error: "Nome, telefone, e-mail e senha são obrigatórios.",
      });
    }

    if (!senhaAtendePolitica(senha)) {
      return res.status(400).json({
        error:
          "A senha deve ter pelo menos 6 caracteres, uma letra maiúscula e uma minúscula.",
      });
    }

    const emailFormatado = email.toLowerCase().trim();

    const { data: usuarioExistente, error: erroBusca } = await supabase
      .from("profissionais")
      .select("id")
      .eq("email", emailFormatado)
      .limit(1);

    if (erroBusca) throw erroBusca;

    if (usuarioExistente && usuarioExistente.length > 0) {
      return res.status(400).json({
        error: "Já existe uma conta registada com este endereço de e-mail.",
      });
    }

    const senhaHash = await bcrypt.hash(senha, 10);
    const paisContactoFinal =
      paisContacto && paisContacto !== "undefined" ? paisContacto : "+258";

    const { data, error } = await supabase
      .from("profissionais")
      .insert([
        {
          nome: nome.trim(),
          telefone,
          paisContacto: paisContactoFinal,
          email: emailFormatado,
          senha: senhaHash,
          role: "cliente",
          pedido_promocao: "nenhum",
          status: "Disponível",
          domicilio: "Sim",
          verificado: false,
          visualizacoes: 0,
          trabalhos_realizados: 0,
          avaliacao: 0.0,
        },
      ])
      .select("id, nome, telefone, paisContacto, email, role, pedido_promocao");

    if (error) throw error;

    res.status(201).json({ message: "Conta cadastrada com sucesso!", data });
  } catch (error) {
    console.error("Erro no cadastro:", error);
    res.status(500).json({
      error: error.message || "Erro interno ao cadastrar conta.",
    });
  }
});

// 5. Login
app.post("/api/login", async (req, res) => {
  try {
    const { login, senha } = req.body || {};
    if (!login || !senha) {
      return res
        .status(400)
        .json({ error: "Por favor, preencha o contacto/e-mail e a senha." });
    }

    const termo = login.trim();

    const { data: porTelefone } = await supabase
      .from("profissionais")
      .select("*")
      .eq("telefone", termo)
      .maybeSingle();

    const { data: porEmail } = await supabase
      .from("profissionais")
      .select("*")
      .eq("email", termo.toLowerCase())
      .maybeSingle();

    const profissional = porTelefone || porEmail;

    if (!profissional) {
      return res.status(404).json({ error: "Contacto/e-mail incorreto.", tipo: "1" });
    }

    if (profissional.excluido) {
      return res.status(403).json({ error: "Esta conta foi removida." });
    }

    if (!profissional.senha) {
      return res.status(401).json({
        error: "Este profissional não tem senha válida no sistema.",
        tipo: "2",
      });
    }

    const senhaValida = await bcrypt.compare(senha, profissional.senha);
    if (!senhaValida) {
      return res.status(401).json({ error: "Senha incorreta.", tipo: "2" });
    }

    delete profissional.senha;

    const token = criarTokenSessao(profissional.id);
    res.status(200).json({ message: "Login efetuado com sucesso!", profissional, token });
  } catch (error) {
    console.error("Erro no login:", error);
    res.status(500).json({ error: error.message || "Erro interno no servidor." });
  }
});

// 6. Verificar email, token web e código mobile de recuperação (30 min)
app.post("/api/login/verificar", async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ error: "Por favor, preencha o e-mail." });
    }

    const emailLimpo = email.trim().toLowerCase();

    const { data: profissional, error } = await supabase
      .from("profissionais")
      .select("id, email, reset_expira, reset_codigo_expira")
      .eq("email", emailLimpo)
      .maybeSingle();

    if (error || !profissional) {
      return res
        .status(404)
        .json({ error: "Nenhuma conta encontrada com este e-mail.", tipo: "0" });
    }

    const agora = Date.now();
    const tokenExpiraMs = profissional.reset_expira
      ? new Date(profissional.reset_expira).getTime()
      : 0;
    const codigoExpiraMs = profissional.reset_codigo_expira
      ? new Date(profissional.reset_codigo_expira).getTime()
      : 0;

    const tokenAtivo = tokenExpiraMs > agora;
    const codigoAtivo = codigoExpiraMs > agora;
    const pedidoAtivo = tokenAtivo || codigoAtivo;

    return res.status(200).json({
      message: "Conta encontrada!",
      tokenAtivo,
      codigoAtivo,
      pedidoAtivo,
      acaoSugerida: pedidoAtivo ? "REENVIAR" : "ENVIAR",
      expiraEm: codigoAtivo
        ? profissional.reset_codigo_expira
        : tokenAtivo
          ? profissional.reset_expira
          : null,
    });
  } catch (error) {
    console.error("Erro no login/verificar:", error);
    return res.status(500).json({ error: error.message || "Erro interno no servidor." });
  }
});

// 7. Atualizar perfil
app.put("/api/profissionais/:id", upload.single("foto"), async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const {
      nome,
      status,
      telefone,
      whatsapp,
      email,
      profissao,
      localizacao,
      trabalho,
      domicilio,
      paisContacto,
      paisWhat,
      senha,
      senhaAtual,
      senhaNova,
      confirmarSenha,
      role,
      pedido_promocao,
    } = body;

    const usuarioAutenticado = await obterUsuarioAutenticado(req);

    if (!usuarioAutenticado) {
      return res.status(401).json({ error: "Sessão inválida ou expirada." });
    }

    const ehAdmin = usuarioAutenticado.role === "admin";

    if (!ehAdmin && String(usuarioAutenticado.id) !== String(id)) {
      return res.status(403).json({
        error: "Não tens permissão para alterar este perfil.",
      });
    }

    const senhaAtualLimpa = String(senhaAtual || "").trim();
    const novaSenha = String(senhaNova || senha || "").trim();
    const confirmarSenhaLimpa = String(confirmarSenha || "").trim();

    const alterandoSenha = Boolean(
      senhaAtualLimpa || novaSenha || confirmarSenhaLimpa
    );

    if (alterandoSenha) {
      if (!senhaAtualLimpa) {
        return res.status(400).json({ error: "A senha antiga é obrigatória." });
      }

      if (!novaSenha) {
        return res.status(400).json({ error: "A senha nova é obrigatória." });
      }

      if (!senhaAtendePolitica(novaSenha)) {
        return res.status(400).json({
          error:
            "A nova senha deve ter pelo menos 6 caracteres, uma letra maiúscula e uma minúscula.",
        });
      }

      if (novaSenha !== confirmarSenhaLimpa) {
        return res.status(400).json({
          error: "A nova senha e a confirmação não coincidem.",
        });
      }
    }

    const { data: profissionalAtual, error: erroBusca } = await supabase
      .from("profissionais")
      .select("foto, role, senha")
      .eq("id", id)
      .single();

    if (erroBusca || !profissionalAtual) {
      return res.status(404).json({ error: "Profissional não encontrado." });
    }

    if (alterandoSenha) {
      const senhaCorreta = await bcrypt.compare(
        senhaAtualLimpa,
        profissionalAtual.senha
      );

      if (!senhaCorreta) {
        return res.status(400).json({
          error: "A senha antiga está incorreta.",
        });
      }
    }

    let novaFotoUrl = profissionalAtual.foto;

    if (req.file) {
      const caminhoAntigo = extrairCaminhoBucket(
        profissionalAtual.foto,
        "profissionais"
      );

      if (caminhoAntigo) {
        await supabase.storage.from("profissionais").remove([caminhoAntigo]);
      }

      novaFotoUrl = await uploadParaStorage(req.file, "profissionais", "perfis");
    }

    const camposAtualizacao = {};

    const definirSePresente = (chave, valor) => {
      if (valor !== undefined && valor !== null && valor !== "undefined") {
        camposAtualizacao[chave] = valor;
      }
    };

    definirSePresente("nome", nome);
    definirSePresente("status", status);
    definirSePresente("telefone", telefone);
    definirSePresente("whatsapp", whatsapp);
    if (email !== undefined && email !== null && email !== "undefined") {
      const emailLimpo = String(email).trim().toLowerCase();
      if (emailLimpo) {
        camposAtualizacao.email = emailLimpo;
      }
    }
    definirSePresente("profissao", profissao);
    definirSePresente("localizacao", localizacao);
    definirSePresente("trabalho", trabalho);
    definirSePresente("domicilio", domicilio);
    definirSePresente("paisContacto", paisContacto);
    definirSePresente("paisWhat", paisWhat);

    if (req.file) {
      camposAtualizacao.foto = novaFotoUrl;
    }

    if (alterandoSenha) {
      camposAtualizacao.senha = await bcrypt.hash(novaSenha, 10);
    }

    if (role !== undefined && ehAdmin) {
      const rolesPermitidos = ["cliente", "profissional", "admin"];
      if (!rolesPermitidos.includes(role)) {
        return res.status(400).json({ error: "Role inválido." });
      }
      camposAtualizacao.role = role;
    }

    if (pedido_promocao !== undefined && ehAdmin) {
      const estadosPermitidos = ["nenhum", "pendente", "aprovado", "rejeitado"];
      if (!estadosPermitidos.includes(pedido_promocao)) {
        return res.status(400).json({ error: "Estado de pedido inválido." });
      }
      camposAtualizacao.pedido_promocao = pedido_promocao;
    }

    if (Object.keys(camposAtualizacao).length === 0) {
      return res.status(400).json({
        error: "Nenhum campo válido enviado para atualização.",
      });
    }

    const { data: profissionalAtualizado, error: updateError } = await supabase
      .from("profissionais")
      .update(camposAtualizacao)
      .eq("id", id)
      .select();

    if (updateError) {
      console.error("Erro ao atualizar banco:", updateError);
      return res.status(500).json({
        error: "Erro ao guardar as alterações no perfil.",
      });
    }

    const perfilAtualizado = profissionalAtualizado[0];
    if (perfilAtualizado) {
      delete perfilAtualizado.senha;
    }

    return res.status(200).json({
      message: "Perfil atualizado com sucesso!",
      profissional: perfilAtualizado,
    });
  } catch (error) {
    console.error("Erro na atualização do perfil:", error);
    return res.status(500).json({
      error: "Erro interno ao atualizar perfil.",
    });
  }
});

// 7b. Solicitar promoção para trabalhador
app.post("/api/profissionais/:id/solicitar-promocao", async (req, res) => {
  try {
    const { id } = req.params;
    const usuarioAutenticado = await obterUsuarioAutenticado(req);

    if (!usuarioAutenticado) {
      return res.status(401).json({ error: "Sessão inválida ou expirada." });
    }

    const ehAdmin = usuarioAutenticado.role === "admin";
    if (!ehAdmin && String(usuarioAutenticado.id) !== String(id)) {
      return res.status(403).json({
        error: "Não tens permissão para solicitar promoção desta conta.",
      });
    }

    const { data: atual, error: erroBusca } = await supabase
      .from("profissionais")
      .select("id, role, pedido_promocao, excluido")
      .eq("id", id)
      .maybeSingle();

    if (erroBusca || !atual || atual.excluido) {
      return res.status(404).json({ error: "Conta não encontrada." });
    }

    if (atual.role === "profissional" || atual.role === "admin") {
      return res.status(400).json({
        error: "A conta já é de trabalhador.",
        role: atual.role,
        pedido_promocao: "aprovado",
      });
    }

    const { profissao, area_id, trabalho, whatsapp, paisWhat, localizacao, domicilio } =
      req.body || {};

    const campos = {
      pedido_promocao: "pendente",
      pedido_promocao_em: new Date().toISOString(),
      pedido_promocao_obs: null,
    };

    if (profissao) campos.profissao = String(profissao).trim();
    if (area_id !== undefined && area_id !== null) campos.area_id = area_id;
    if (trabalho !== undefined) campos.trabalho = trabalho;
    if (whatsapp !== undefined) campos.whatsapp = whatsapp;
    if (paisWhat !== undefined) campos.paisWhat = paisWhat;
    if (localizacao !== undefined) campos.localizacao = localizacao;
    if (domicilio !== undefined) campos.domicilio = domicilio;

    const { data: atualizado, error: erroUpdate } = await supabase
      .from("profissionais")
      .update(campos)
      .eq("id", id)
      .select(
        "id, nome, email, role, profissao, area_id, whatsapp, paisWhat, localizacao, trabalho, domicilio, pedido_promocao, pedido_promocao_em, pedido_promocao_obs"
      )
      .single();

    if (erroUpdate) throw erroUpdate;

    return res.status(200).json({
      message:
        "Pedido de promoção enviado! Aguarda aprovação do administrador.",
      profissional: atualizado,
    });
  } catch (error) {
    console.error("Erro ao solicitar promoção:", error);
    return res
      .status(500)
      .json({ error: "Erro interno ao enviar pedido de promoção." });
  }
});

// 8. Esqueci a senha
app.post("/api/esquecisenha", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "E-mail obrigatório." });

    const { data: profissional, error } = await supabase
      .from("profissionais")
      .select("id, nome, email, reset_codigo_expira")
      .eq("email", email)
      .maybeSingle();

    if (error || !profissional) {
      return res.status(404).json({ error: "E-mail não encontrado." });
    }

    const codigo = gerarCodigoRecuperacao();
    const codigoHash = hashCodigoRecuperacao(codigo);
    const resetToken = crypto.randomBytes(32).toString("hex");
    const expiraIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    const { error: updateError } = await supabase
      .from("profissionais")
      .update({
        reset_token: resetToken,
        reset_expira: expiraIso,
        reset_codigo_hash: codigoHash,
        reset_codigo_expira: expiraIso,
      })
      .eq("id", profissional.id);

    if (updateError) {
      return res.status(500).json({
        error: "Erro ao gerar código de recuperação. Tenta novamente mais tarde.",
      });
    }

    const frontendUrl = process.env.FRONTEND_URL || "";
    const linkRedefinicao = frontendUrl
      ? `${frontendUrl}/?token=${resetToken}&Page=1`
      : "";

    try {
      await enviarEmailBrevo({
        to: email,
        subject: "Recuperação de Conta - Código de Redefinição",
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px; background-color: #ffffff;">
            <div style="text-align: center; padding-bottom: 20px; border-bottom: 2px solid #f1f5f9;">
              <h1 style="color: #1e293b; margin: 0; font-size: 22px;">Trabalhador Livre</h1>
              <p style="color: #64748b; margin: 4px 0 0 0; font-size: 13px;">Conectando trabalhadores informais a oportunidades em Quelimane</p>
            </div>
            <div style="padding: 24px 0; color: #334155; line-height: 1.6;">
              <p style="font-size: 16px; margin-top: 0;">Olá, <strong>${profissional.nome}</strong>,</p>
              <p>Recebemos uma solicitação para redefinir a palavra-passe da tua conta na plataforma <strong>Trabalhador Livre - Quelimane</strong>.</p>
              <p>Usa o código abaixo na aplicação mobile:</p>
              <div style="text-align: center; margin: 24px 0;">
                <span style="display: inline-block; letter-spacing: 6px; font-size: 28px; font-weight: bold; color: #0f172a; background-color: #f1f5f9; padding: 12px 24px; border-radius: 8px; border: 1px solid #cbd5e1;">
                  ${codigo}
                </span>
              </div>
              ${
                linkRedefinicao
                  ? `<p style="font-size: 13px; color: #64748b;">Se preferires usar o navegador web: <a href="${linkRedefinicao}" style="color: #2563eb;">Redefinir Minha Senha</a></p>`
                  : ""
              }
              <div style="font-size: 13px; color: #475569; background-color: #f8fafc; padding: 14px; border-left: 4px solid #2563eb; border-radius: 4px;">
                <strong>Nota de Segurança:</strong> Este código é individual, de uso único e expira em <strong>30 minutos</strong>.
              </div>
            </div>
            <div style="border-top: 1px solid #f1f5f9; padding-top: 20px; text-align: center; color: #94a3b8; font-size: 12px;">
              <p style="margin: 0; font-weight: bold; color: #64748b;">Trabalhador Livre - Quelimane</p>
            </div>
          </div>
        `,
      });
    } catch (emailErr) {
      console.error("Erro ao enviar email via Brevo API:", emailErr);
      return res.status(500).json({
        error: emailErr?.message || "Erro ao enviar e-mail de recuperação.",
      });
    }

    return res.status(200).json({
      message: "Código de recuperação enviado com sucesso!",
      expiraEm: expiraIso,
    });
  } catch (err) {
    console.error("Erro geral na rota /api/esquecisenha:", err);
    return res
      .status(500)
      .json({ error: err?.message || "Erro ao processar pedido de recuperação." });
  }
});

// 9. Redefinir senha
app.post("/api/redefinir-senha", async (req, res) => {
  const { token, codigo, email, novaSenha } = req.body || {};
  const valorCredencial = String(codigo || token || "").trim();

  if (!valorCredencial) {
    return res
      .status(400)
      .json({ error: "Código ou token de recuperação obrigatório." });
  }

  if (!senhaAtendePolitica(novaSenha)) {
    return res.status(400).json({
      error:
        "A nova senha deve ter pelo menos 6 caracteres, uma letra maiúscula e uma minúscula.",
    });
  }

  try {
    let profissional = null;

    if (codigo && email) {
      const emailLimpo = String(email).trim().toLowerCase();
      const { data, error } = await supabase
        .from("profissionais")
        .select("id, reset_codigo_hash, reset_codigo_expira")
        .eq("email", emailLimpo)
        .maybeSingle();

      if (error || !data || !data.reset_codigo_hash) {
        return res.status(400).json({ error: "Código inválido ou expirado." });
      }

      if (new Date() > new Date(data.reset_codigo_expira)) {
        return res.status(400).json({
          error: "O código de recuperação expirou. Pede um novo código.",
        });
      }

      const hashRecebido = hashCodigoRecuperacao(codigo);
      const bufferEsperado = Buffer.from(data.reset_codigo_hash, "hex");
      const bufferRecebido = Buffer.from(hashRecebido, "hex");

      if (
        bufferEsperado.length !== bufferRecebido.length ||
        !crypto.timingSafeEqual(bufferEsperado, bufferRecebido)
      ) {
        return res.status(400).json({ error: "Código de recuperação inválido." });
      }

      profissional = data;
    } else {
      const { data, error } = await supabase
        .from("profissionais")
        .select("id, reset_expira")
        .eq("reset_token", valorCredencial)
        .maybeSingle();

      if (error || !data) {
        return res.status(400).json({ error: "Token inválido ou expirado." });
      }

      if (new Date() > new Date(data.reset_expira)) {
        return res.status(400).json({
          error: "O link de recuperação expirou. Pede um novo link.",
        });
      }

      profissional = data;
    }

    const senhaHash = await bcrypt.hash(novaSenha, 10);

    const { error: updateError } = await supabase
      .from("profissionais")
      .update({
        senha: senhaHash,
        reset_token: null,
        reset_expira: null,
        reset_codigo_hash: null,
        reset_codigo_expira: null,
      })
      .eq("id", profissional.id);

    if (updateError) {
      return res.status(500).json({ error: "Erro ao guardar a nova palavra-passe." });
    }

    return res
      .status(200)
      .json({ message: "Senha redefinida com sucesso! Já podes fazer login." });
  } catch (err) {
    console.error("Erro ao redefinir palavra-passe:", err);
    return res.status(500).json({ error: "Erro ao redefinir palavra-passe." });
  }
});

// 10. Histórico de avaliações do profissional
app.get("/api/profissionais/:id/avaliacoes", async (req, res) => {
  const { id } = req.params;
  try {
    const { data, error } = await supabase
      .from("avaliacoes")
      .select("*")
      .eq("profissional", id)
      .order("created_at", { ascending: false });

    if (error) throw error;
    res.status(200).json(data || []);
  } catch (erro) {
    console.error("Erro ao buscar avaliações:", erro.message);
    res
      .status(500)
      .json({ error: "Erro ao carregar histórico de avaliações." });
  }
});

// ==================================================================
// ROTAS DE ANÚNCIOS (PÚBLICAS E ADMIN)
// ==================================================================

app.get("/api/anuncios", async (req, res) => {
  try {
    const { data: anuncios, error } = await supabase
      .from("anuncios")
      .select("id, titulo, subtitulo, imagem_url, link_destino, badge, ordem")
      .eq("ativo", true)
      .order("ordem", { ascending: true })
      .order("criado_em", { ascending: false });

    if (error) throw error;

    res.status(200).json(anuncios || []);
  } catch (error) {
    console.error("Erro ao procurar anúncios:", error);
    res
      .status(500)
      .json({ error: "Erro interno ao carregar os anúncios." });
  }
});

app.get("/api/admin/anuncios", verificarAdmin, async (req, res) => {
  try {
    const { data: anuncios, error } = await supabase
      .from("anuncios")
      .select("*")
      .order("ordem", { ascending: true })
      .order("criado_em", { ascending: false });

    if (error) throw error;

    res.status(200).json(anuncios || []);
  } catch (error) {
    console.error("Erro ao listar anúncios no Admin:", error);
    res
      .status(500)
      .json({ error: "Erro interno ao carregar os anúncios do painel." });
  }
});

app.post(
  "/api/admin/anuncios",
  verificarAdmin,
  upload.single("imagem"),
  async (req, res) => {
    try {
      const { titulo, subtitulo, link_destino, badge, imagem_url, ordem, ativo } =
        req.body;

      if (!titulo) {
        return res
          .status(400)
          .json({ error: "O título do anúncio é obrigatório." });
      }

      let fotoUrlFinal = null;

      if (req.file) {
        fotoUrlFinal = await uploadParaStorage(req.file, "anuncios");
      } else if (imagem_url && imagem_url.trim() !== "") {
        fotoUrlFinal = imagem_url.trim();
      } else {
        return res.status(400).json({
          error:
            "É necessário selecionar um ficheiro de imagem ou fornecer uma URL válida.",
        });
      }

      let ativoBool = true;
      if (ativo !== undefined) {
        ativoBool = typeof ativo === "boolean" ? ativo : ativo === "true";
      }

      const { data, error } = await supabase
        .from("anuncios")
        .insert([
          {
            titulo,
            subtitulo: subtitulo || null,
            imagem_url: fotoUrlFinal,
            link_destino: link_destino || null,
            badge: badge || "Patrocinado",
            ordem: ordem ? parseInt(ordem, 10) : 0,
            ativo: ativoBool,
          },
        ])
        .select();

      if (error) throw error;

      res.status(201).json({
        message: "Anúncio cadastrado com sucesso!",
        data: data[0],
      });
    } catch (error) {
      console.error("Erro ao cadastrar anúncio:", error);
      res
        .status(500)
        .json({ error: error.message || "Erro interno ao cadastrar o anúncio." });
    }
  }
);

app.put(
  "/api/admin/anuncios/:id",
  verificarAdmin,
  upload.single("imagem"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { titulo, subtitulo, link_destino, badge, imagem_url, ordem, ativo } =
        req.body;

      const idNumero = parseInt(id, 10);
      if (isNaN(idNumero)) {
        return res.status(400).json({ error: "ID de anúncio inválido." });
      }

      const { data: anuncioAntigo, error: errorBusca } = await supabase
        .from("anuncios")
        .select("*")
        .eq("id", idNumero)
        .single();

      if (errorBusca || !anuncioAntigo) {
        return res.status(404).json({ error: "Anúncio não encontrado." });
      }

      let fotoUrlFinal = anuncioAntigo.imagem_url;

      if (req.file) {
        fotoUrlFinal = await uploadParaStorage(req.file, "anuncios");

        const caminhoAntigo = extrairCaminhoStorage(
          anuncioAntigo.imagem_url,
          "anuncios"
        );
        if (caminhoAntigo) {
          await supabase.storage.from("anuncios").remove([caminhoAntigo]);
        }
      } else if (
        imagem_url &&
        imagem_url.trim() !== "" &&
        imagem_url !== anuncioAntigo.imagem_url
      ) {
        fotoUrlFinal = imagem_url.trim();

        const caminhoAntigo = extrairCaminhoStorage(
          anuncioAntigo.imagem_url,
          "anuncios"
        );
        if (caminhoAntigo) {
          await supabase.storage.from("anuncios").remove([caminhoAntigo]);
        }
      }

      let ativoBool = anuncioAntigo.ativo;
      if (ativo !== undefined) {
        ativoBool = typeof ativo === "boolean" ? ativo : ativo === "true";
      }

      const { data, error } = await supabase
        .from("anuncios")
        .update({
          titulo: titulo || anuncioAntigo.titulo,
          subtitulo:
            subtitulo !== undefined ? subtitulo : anuncioAntigo.subtitulo,
          imagem_url: fotoUrlFinal,
          link_destino:
            link_destino !== undefined
              ? link_destino
              : anuncioAntigo.link_destino,
          badge: badge !== undefined ? badge : anuncioAntigo.badge,
          ordem: ordem !== undefined ? parseInt(ordem, 10) : anuncioAntigo.ordem,
          ativo: ativoBool,
        })
        .eq("id", idNumero)
        .select();

      if (error) throw error;

      res.status(200).json({
        message: "Anúncio atualizado com sucesso!",
        data: data[0],
      });
    } catch (error) {
      console.error("Erro ao atualizar anúncio:", error);
      res
        .status(500)
        .json({ error: error.message || "Erro interno ao atualizar o anúncio." });
    }
  }
);

// ==================================================================
// ROTAS DE ADMINISTRAÇÃO (GERAL)
// ==================================================================

// ---- VERSÕES E UPLOAD DE APK (ADMIN) ----

app.get("/api/admin/app/versao", verificarAdmin, async (req, res) => {
  try {
    const estado = await carregarEstadoVersoes();
    return res.status(200).json(estado.resposta);
  } catch (err) {
    console.error("Erro ao obter versão do app no Admin:", err);
    return res
      .status(500)
      .json({ error: "Erro ao carregar configuração de versão." });
  }
});

app.post(
  "/api/admin/app/versoes/upload",
  verificarAdmin,
  upload.single("apk"),
  async (req, res) => {
    try {
      const file = req.file;
      if (!file) {
        return res
          .status(400)
          .json({ error: "Ficheiro .apk obrigatório (campo 'apk')." });
      }

      const body = req.body || {};
      const versionCode = Number(body.version_code ?? body.latestVersionCode);
      const versionName = String(
        body.version_name ?? body.latestVersionName ?? ""
      ).trim();
      const minSupportedVersionCode = Number(
        body.min_supported_version_code ?? body.minSupportedVersionCode ?? 1
      );
      const titulo = String(
        body.titulo || `Atualização — v${versionName}`
      ).trim();
      const novidades = String(body.novidades ?? body.mensagem ?? "").trim();
      const downloadDisponivel = parseBoolean(body.download_disponivel, true);
      const eAtual = parseBoolean(body.e_atual, true);

      if (
        !Number.isInteger(versionCode) ||
        versionCode < 1 ||
        !Number.isInteger(minSupportedVersionCode) ||
        minSupportedVersionCode < 1
      ) {
        return res.status(400).json({
          error:
            "version_code e min_supported_version_code devem ser inteiros maiores ou iguais a 1.",
        });
      }

      if (!versionName) {
        return res.status(400).json({ error: "version_name é obrigatório." });
      }

      const versionArquivo = sanitizarVersaoArquivo(versionName);
      const sha256 = crypto
        .createHash("sha256")
        .update(file.buffer)
        .digest("hex");
      const tamanhoMb = Number((file.size / (1024 * 1024)).toFixed(2));
      const storagePath = `android/trabalhador-livre-v${versionArquivo}-code${versionCode}.apk`;

      const { error: uploadError } = await supabase.storage
        .from(BUCKET_RELEASES)
        .upload(storagePath, file.buffer, {
          contentType: "application/vnd.android.package-archive",
          upsert: true,
        });

      if (uploadError) throw uploadError;

      const { data: publicUrlData } = supabase.storage
        .from(BUCKET_RELEASES)
        .getPublicUrl(storagePath);

      const { data: versao, error: dbError } = await supabase
        .from("app_versoes")
        .upsert(
          {
            version_code: versionCode,
            version_name: versionName,
            min_supported_version_code: minSupportedVersionCode,
            titulo,
            novidades,
            apk_url: publicUrlData.publicUrl,
            tamanho_mb: tamanhoMb,
            sha256,
            download_disponivel: downloadDisponivel,
            e_atual: eAtual,
            publicado_em: new Date().toISOString(),
          },
          { onConflict: "version_code" }
        )
        .select()
        .single();

      if (dbError) throw dbError;

      if (req.adminUsuario?.id) {
        await supabase
          .from("app_config")
          .update({ updated_by: req.adminUsuario.id })
          .eq("id", 1);
      }

      const estado = await carregarEstadoVersoes();

      return res.status(201).json({
        message: "APK enviado e versão registada com sucesso!",
        storagePath,
        versao,
        data: estado.resposta,
      });
    } catch (err) {
      console.error("Erro no upload de APK:", err);
      return res
        .status(500)
        .json({ error: err.message || "Erro ao fazer upload do APK." });
    }
  }
);

app.put("/api/admin/app/versao", verificarAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const versionCode = Number(body.version_code ?? body.latestVersionCode);
    const minSupportedVersionCode = Number(
      body.min_supported_version_code ?? body.minSupportedVersionCode ?? 1
    );
    const versionName = String(
      body.version_name ?? body.latestVersionName ?? ""
    ).trim();
    const apkUrl = String(body.apk_url ?? body.apkUrl ?? "").trim();
    const titulo = String(body.titulo || "Nova versão disponível").trim();
    const novidades = String(
      body.novidades ??
        body.mensagem ??
        "Atualize a aplicação para continuar a usar o Trabalhador Livre."
    ).trim();
    const sha256 = String(body.sha256 || "").trim();
    const tamanhoMb =
      body.tamanho_mb !== undefined && body.tamanho_mb !== null && body.tamanho_mb !== ""
        ? Number(body.tamanho_mb)
        : null;
    const downloadDisponivel = parseBoolean(body.download_disponivel, true);
    const eAtual = parseBoolean(body.e_atual, true);

    if (
      !Number.isInteger(versionCode) ||
      versionCode < 1 ||
      !Number.isInteger(minSupportedVersionCode) ||
      minSupportedVersionCode < 1
    ) {
      return res.status(400).json({
        error:
          "version_code e min_supported_version_code devem ser inteiros maiores ou iguais a 1.",
      });
    }

    if (!versionName) {
      return res.status(400).json({ error: "version_name é obrigatório." });
    }

    if (apkUrl && !/^https?:\/\//i.test(apkUrl)) {
      return res
        .status(400)
        .json({ error: "apk_url deve começar por http:// ou https://." });
    }

    const { data: versao, error } = await supabase
      .from("app_versoes")
      .upsert(
        {
          version_code: versionCode,
          version_name: versionName,
          min_supported_version_code: minSupportedVersionCode,
          titulo,
          novidades,
          apk_url: apkUrl,
          tamanho_mb: Number.isFinite(tamanhoMb) ? tamanhoMb : null,
          sha256,
          download_disponivel: downloadDisponivel,
          e_atual: eAtual,
          publicado_em: new Date().toISOString(),
        },
        { onConflict: "version_code" }
      )
      .select()
      .single();

    if (error) throw error;

    const camposConfig = {
      updated_at: new Date().toISOString(),
      updated_by: req.adminUsuario?.id || null,
    };
    if (body.global_download_disponivel !== undefined) {
      camposConfig.download_disponivel = parseBoolean(
        body.global_download_disponivel,
        true
      );
    }

    await supabase.from("app_config").update(camposConfig).eq("id", 1);

    const estado = await carregarEstadoVersoes();

    return res.status(200).json({
      message: "Versão guardada com sucesso!",
      versao,
      data: estado.resposta,
    });
  } catch (err) {
    console.error("Erro ao atualizar versão do app:", err);
    return res
      .status(500)
      .json({ error: "Erro ao atualizar configuração de versão." });
  }
});

app.patch(
  "/api/admin/app/versoes/:versionCode/ativar",
  verificarAdmin,
  async (req, res) => {
    try {
      const versionCode = Number(req.params.versionCode);
      if (!Number.isInteger(versionCode) || versionCode < 1) {
        return res.status(400).json({ error: "versionCode inválido." });
      }

      const { data: versao, error } = await supabase
        .from("app_versoes")
        .update({ e_atual: true })
        .eq("version_code", versionCode)
        .select()
        .single();

      if (error || !versao) {
        return res.status(404).json({ error: "Versão não encontrada." });
      }

      if (req.adminUsuario?.id) {
        await supabase
          .from("app_config")
          .update({ updated_by: req.adminUsuario.id })
          .eq("id", 1);
      }

      const estado = await carregarEstadoVersoes();
      return res.status(200).json({
        message: `Versão ${versao.version_name} marcada como atual.`,
        versao,
        data: estado.resposta,
      });
    } catch (err) {
      console.error("Erro ao ativar versão:", err);
      return res.status(500).json({ error: "Erro ao ativar versão." });
    }
  }
);

app.patch(
  "/api/admin/app/versoes/:versionCode/disponibilidade",
  verificarAdmin,
  async (req, res) => {
    try {
      const versionCode = Number(req.params.versionCode);
      const { download_disponivel } = req.body || {};

      if (!Number.isInteger(versionCode) || versionCode < 1) {
        return res.status(400).json({ error: "versionCode inválido." });
      }

      if (typeof download_disponivel !== "boolean") {
        return res
          .status(400)
          .json({ error: "download_disponivel deve ser booleano." });
      }

      const { data: versao, error } = await supabase
        .from("app_versoes")
        .update({ download_disponivel })
        .eq("version_code", versionCode)
        .select()
        .single();

      if (error || !versao) {
        return res.status(404).json({ error: "Versão não encontrada." });
      }

      return res.status(200).json({
        message: "Disponibilidade atualizada.",
        versao,
      });
    } catch (err) {
      console.error("Erro ao atualizar disponibilidade:", err);
      return res
        .status(500)
        .json({ error: "Erro ao atualizar disponibilidade." });
    }
  }
);

app.delete(
  "/api/admin/app/versoes/:versionCode",
  verificarAdmin,
  async (req, res) => {
    try {
      const versionCode = Number(req.params.versionCode);
      if (!Number.isInteger(versionCode) || versionCode < 1) {
        return res.status(400).json({ error: "versionCode inválido." });
      }

      const { data: versao, error: erroBusca } = await supabase
        .from("app_versoes")
        .select("*")
        .eq("version_code", versionCode)
        .maybeSingle();

      if (erroBusca || !versao) {
        return res.status(404).json({ error: "Versão não encontrada." });
      }

      if (versao.e_atual) {
        return res.status(400).json({
          error:
            "Não podes eliminar a versão marcada como atual. Ativa outra versão primeiro.",
        });
      }

      const caminhoStorage = extrairCaminhoBucket(
        versao.apk_url,
        BUCKET_RELEASES
      );
      if (caminhoStorage) {
        await supabase.storage.from(BUCKET_RELEASES).remove([caminhoStorage]);
      }

      const { error: erroDelete } = await supabase
        .from("app_versoes")
        .delete()
        .eq("version_code", versionCode);

      if (erroDelete) throw erroDelete;

      return res.status(200).json({
        message: `Versão ${versao.version_name} removida com sucesso.`,
      });
    } catch (err) {
      console.error("Erro ao eliminar versão:", err);
      return res.status(500).json({ error: "Erro ao eliminar versão." });
    }
  }
);

// ---- PROMOÇÕES (ADMIN) ----

app.get("/api/admin/promocoes", verificarAdmin, async (req, res) => {
  try {
    const statusSolicitado = String(req.query.status || "pendente").toLowerCase();
    const statusValido = ["pendente", "aprovado", "rejeitado"].includes(
      statusSolicitado
    )
      ? statusSolicitado
      : "pendente";

    const { data, error } = await supabase
      .from("profissionais")
      .select(
        "id, nome, email, telefone, paisContacto, role, profissao, area_id, whatsapp, paisWhat, localizacao, trabalho, domicilio, foto, pedido_promocao, pedido_promocao_em, pedido_promocao_obs, aprovado_por, aprovado_em"
      )
      .eq("pedido_promocao", statusValido)
      .or("excluido.is.null,excluido.eq.false")
      .order("pedido_promocao_em", { ascending: false });

    if (error) throw error;
    return res.status(200).json({ data: data || [] });
  } catch (err) {
    console.error("Erro ao listar pedidos de promoção:", err);
    return res
      .status(500)
      .json({ error: "Erro ao carregar pedidos de promoção." });
  }
});

app.patch("/api/admin/promocoes/:id", verificarAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { acao, obs } = req.body || {};

    if (!["aprovar", "rejeitar"].includes(acao)) {
      return res
        .status(400)
        .json({ error: "Ação inválida. Use 'aprovar' ou 'rejeitar'." });
    }

    const { data: atual, error: erroBusca } = await supabase
      .from("profissionais")
      .select("id, role, pedido_promocao, excluido")
      .eq("id", id)
      .maybeSingle();

    if (erroBusca || !atual || atual.excluido) {
      return res.status(404).json({ error: "Conta não encontrada." });
    }

    const ehAprovar = acao === "aprovar";
    const campos = {
      pedido_promocao: ehAprovar ? "aprovado" : "rejeitado",
      pedido_promocao_obs: obs ? String(obs).trim() : null,
      aprovado_por: req.adminUsuario?.id || req.headers["x-admin-id"] || null,
      aprovado_em: new Date().toISOString(),
    };

    if (ehAprovar) {
      campos.role = "profissional";
    }

    const { data, error } = await supabase
      .from("profissionais")
      .update(campos)
      .eq("id", id)
      .select(
        "id, nome, email, role, profissao, pedido_promocao, pedido_promocao_obs, aprovado_por, aprovado_em"
      )
      .single();

    if (error) throw error;

    return res.status(200).json({
      message: ehAprovar
        ? "Promoção aprovada e conta atualizada para trabalhador."
        : "Pedido de promoção rejeitado.",
      profissional: data,
    });
  } catch (err) {
    console.error("Erro ao decidir promoção:", err);
    return res
      .status(500)
      .json({ error: "Erro ao processar decisão da promoção." });
  }
});

// ---- PROFISSIONAIS (ADMIN) ----

app.get("/api/admin/profissionais", verificarAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("profissionais")
      .select("*")
      .or("excluido.is.null,excluido.eq.false")
      .order("created_at", { ascending: false });

    if (error) throw error;
    const limpos = (data || []).map((item) => {
      const copia = { ...item };
      delete copia.senha;
      return copia;
    });
    return res.status(200).json(limpos);
  } catch (err) {
    console.error(
      "Erro ao listar todos os profissionais para o Admin:",
      err.message
    );
    return res
      .status(500)
      .json({ error: "Erro ao carregar a lista do painel administrativo." });
  }
});

app.patch(
  "/api/admin/profissionais/:id/status",
  verificarAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { verificado, destaque, bloqueado } = req.body;

    const campos = {};
    if (typeof verificado !== "undefined") campos.verificado = verificado;
    if (typeof destaque !== "undefined") campos.destaque = destaque;
    if (typeof bloqueado !== "undefined") campos.bloqueado = bloqueado;

    if (Object.keys(campos).length === 0) {
      return res.status(400).json({ error: "Nenhum campo válido enviado." });
    }

    try {
      const { data, error } = await supabase
        .from("profissionais")
        .update(campos)
        .eq("id", id)
        .select();

      if (error) throw error;

      return res.status(200).json({
        message: "Status atualizado com sucesso!",
        profissional: data[0],
      });
    } catch (err) {
      console.error("Erro ao atualizar status:", err);
      return res
        .status(500)
        .json({ error: "Erro ao atualizar status do profissional." });
    }
  }
);

app.delete("/api/admin/profissionais/:id", verificarAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    const { data, error } = await supabase
      .from("profissionais")
      .update({ excluido: true })
      .eq("id", id)
      .select();

    if (error) throw error;

    return res.status(200).json({
      message: "Profissional movido para a lixeira com sucesso!",
      profissional: data[0],
    });
  } catch (err) {
    console.error("Erro ao excluir profissional:", err);
    return res.status(500).json({ error: "Erro ao excluir profissional." });
  }
});

// ---- CATEGORIAS / ÁREAS (ADMIN) ----

app.post(
  "/api/admin/categorias",
  verificarAdmin,
  upload.single("foto"),
  async (req, res) => {
    const { nome, oque_faz, quando_chamar } = req.body;

    if (!nome || !nome.trim()) {
      return res.status(400).json({ mensagem: "O nome da área é obrigatório." });
    }

    try {
      let fotoUrl = null;

      if (req.file) {
        fotoUrl = await uploadParaStorage(req.file, "profissionais", "areas");
      } else if (req.body.foto && typeof req.body.foto === "string") {
        fotoUrl = req.body.foto.trim();
      }

      const { data, error } = await supabase
        .from("areas")
        .insert([
          {
            nome: nome.trim(),
            foto: fotoUrl,
            oque_faz: oque_faz ? oque_faz.trim() : null,
            quando_chamar: quando_chamar ? quando_chamar.trim() : null,
          },
        ])
        .select();

      if (error) throw error;

      return res.status(201).json(data[0]);
    } catch (err) {
      console.error("Erro ao cadastrar categoria:", err.message);
      return res
        .status(500)
        .json({ mensagem: "Erro interno ao guardar a categoria." });
    }
  }
);

app.delete("/api/admin/categorias/:id", verificarAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    const { data: categoria } = await supabase
      .from("areas")
      .select("foto")
      .eq("id", id)
      .maybeSingle();

    if (categoria?.foto) {
      const caminho = extrairCaminhoBucket(categoria.foto, "profissionais");
      if (caminho) {
        await supabase.storage.from("profissionais").remove([caminho]);
      }
    }

    const { error } = await supabase.from("areas").delete().eq("id", id);
    if (error) throw error;

    return res
      .status(200)
      .json({ mensagem: "Categoria eliminada com sucesso." });
  } catch (err) {
    console.error("Erro ao eliminar categoria:", err.message);
    return res.status(500).json({ mensagem: "Erro ao eliminar a categoria." });
  }
});

// ---- AVALIAÇÕES (ADMIN) ----

app.get("/api/admin/avaliacoes", verificarAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("avaliacoes")
      .select(
        `
        *,
        profissionais:profissional (
          id,
          nome,
          profissao,
          foto,
          localizacao
        )
      `
      )
      .order("created_at", { ascending: false });

    if (error) throw error;

    return res.status(200).json(data || []);
  } catch (err) {
    console.error("Erro ao listar avaliações:", err.message);
    return res.status(500).json({ error: "Erro ao carregar avaliações." });
  }
});

app.patch(
  "/api/admin/avaliacoes/:id/status",
  verificarAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    if (!["APROVADO", "REJEITADO", "PENDENTE"].includes(status)) {
      return res.status(400).json({ error: "Status inválido." });
    }

    try {
      const { data, error } = await supabase
        .from("avaliacoes")
        .update({ status })
        .eq("id", id)
        .select();

      if (error) throw error;

      return res.status(200).json({
        message: `Avaliação ${status.toLowerCase()} com sucesso!`,
        avaliacao: data[0],
      });
    } catch (err) {
      console.error("Erro ao atualizar status da avaliação:", err.message);
      return res.status(500).json({ error: "Erro ao atualizar avaliação." });
    }
  }
);

app.delete("/api/admin/avaliacoes/:id", verificarAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    const { error } = await supabase.from("avaliacoes").delete().eq("id", id);
    if (error) throw error;

    return res.status(200).json({ mensagem: "Avaliação apagada com sucesso." });
  } catch (err) {
    console.error("Erro ao apagar avaliação:", err.message);
    return res.status(500).json({ error: "Erro ao apagar avaliação." });
  }
});

// ==================================================================
// SERVIDOR / PORTA
// ==================================================================
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Servidor a executar na porta ${PORT}`);
});
