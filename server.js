// Amigo Havaiana
// - Participantes acessam "/" e cadastram nome, e-mail e número do chinelo.
// - O organizador acessa "/admin" (senha) para enviar convites, acompanhar e,
//   a partir da data do sorteio, sortear e enviar os resultados por e-mail.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const nodemailer = require("nodemailer");
const EMAILS = require("./emails");

/* ---------- .env simples (sem dependência extra) ---------- */
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
// Senha padrão do /admin; para trocar, defina ADMIN_PASSWORD (.env local ou Variables no Railway).
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "AMIGOSECRETO";
// Valores iniciais vindos do ambiente. Depois podem ser alterados na tela /admin
// (ficam salvos no data.json e valem por cima destes).
const ENV = {
  drawDate: process.env.DRAW_DATE || "2026-12-01",
  inscricaoAte: process.env.INSCRICAO_ATE || "",
  entregaDate: process.env.ENTREGA_DATE || "",
  autoAtivo: String(process.env.AUTO_SORTEIO ?? "true").toLowerCase() !== "false",
  autoHora: process.env.AUTO_HORA || "09:00",
  obs: process.env.OBS || "",
};
// No Railway, monte um volume: o Railway define RAILWAY_VOLUME_MOUNT_PATH e os dados ficam lá.
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const DATA_FILE = path.join(DATA_DIR, "data.json");

/* ---------- armazenamento em arquivo JSON ---------- */
function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
  catch { return { participants: [], pairs: null, sorteadoEm: null, convites: {} }; }
}
let DB = load();
function save() {
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(DB, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

/* ---------- e-mail ---------- */
// Sem SMTP_HOST: modo teste, os e-mails só aparecem no console (nada é enviado).
const MODO_TESTE = !process.env.SMTP_HOST;
const transporter = MODO_TESTE
  ? nodemailer.createTransport({ jsonTransport: true })
  : nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: String(process.env.SMTP_SECURE).toLowerCase() === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
const FROM = process.env.MAIL_FROM || process.env.SMTP_USER || "amigo-secreto@localhost";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
async function sendMail(to, subject, html) {
  const info = await transporter.sendMail({ from: FROM, to, subject, html });
  if (MODO_TESTE) {
    const texto = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    console.log(`
[E-MAIL TESTE] Para: ${to}
  Assunto: ${subject}
  ${texto}`);
  }
  return info;
}

const br = (d) => (d ? d.split("-").reverse().join("/") : "");
const diaAnterior = (d) => new Date(new Date(d + "T12:00:00Z").getTime() - 86400000).toISOString().slice(0, 10);
// configuração atual: o que foi salvo no /admin, senão o do ambiente
function CFG() {
  const c = { ...ENV, ...(DB.config || {}) };
  // padrão: inscrições até o dia anterior ao sorteio
  if (!c.inscricaoAte) c.inscricaoAte = diaAnterior(c.drawDate);
  return c;
}
// data de hoje no fuso de São Paulo (AAAA-MM-DD)
const hojeSP = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const isDrawDay = () => hojeSP() >= CFG().drawDate;
// Depois do sorteio, o organizador pode reabrir as inscrições com um link novo
// (/?r=codigo). Só esse link aceita inscrições; os inscritos antigos continuam.
const reabertura = () => (DB.pairs && DB.reabertura) || null;
const codigoValido = (codigo) => !!reabertura() && String(codigo || "") === reabertura().codigo;
function inscricoesAbertas(codigo) {
  if (!DB.pairs) return hojeSP() <= CFG().inscricaoAte;
  return codigoValido(codigo) && hojeSP() <= reabertura().ate;
}
function DATAS(codigo) {
  const c = CFG();
  // pelo link novo, o novo sorteio acontece ao fim das novas inscrições
  if (codigoValido(codigo)) {
    const ate = br(reabertura().ate);
    return { dataBR: ate, inscricaoBR: ate, entregaBR: br(c.entregaDate) };
  }
  return { dataBR: br(c.drawDate), inscricaoBR: br(c.inscricaoAte), entregaBR: br(c.entregaDate) };
}
const OBS = () => CFG().obs;

/* ---------- sorteio: ciclo único (sem repetição, ninguém tira a si mesmo) ---------- */
function drawPairs(ids) {
  const a = ids.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  const pairs = {};
  a.forEach((id, i) => (pairs[id] = a[(i + 1) % a.length]));
  return pairs;
}

/* ---------- app ---------- */
const app = express();
app.set("trust proxy", 1); // atrás do proxy do Railway/Cloudflare: IP real e https
app.use(express.json());
// Página inicial com o endereço real preenchido (prévia do link no WhatsApp)
const INDEX_HTML = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
function baseDe(req) {
  const host = req.get("x-forwarded-host") || req.get("host");
  const proto = (req.get("x-forwarded-proto") || req.protocol).split(",")[0];
  return /^[\w.:\[\]-]+$/.test(host || "") ? `${proto === "https" ? "https" : "http"}://${host}` : BASE_URL;
}
// link de inscrição atual: o normal ou, se as inscrições foram reabertas, o link novo
const linkInscricao = (req) => baseDe(req) + (reabertura() ? `/?r=${reabertura().codigo}` : "");
app.get(["/", "/index.html"], (req, res) => res.type("html").send(INDEX_HTML.replaceAll("__BASE__", baseDe(req))));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s || "");
const isChinelo = (s) => /^\d{2}([\/\-]\d{2})?$/.test(s || "");
const novoParticipante = (nome, email, chinelo) =>
  ({ id: crypto.randomUUID(), nome, email, chinelo, criadoEm: new Date().toISOString(), resultado: null, erro: null });
// lê e valida nome, e-mail e chinelo vindos de um formulário
function lerPessoa(body) {
  const nome = String(body.nome || "").trim().slice(0, 80);
  const email = String(body.email || "").trim().toLowerCase().slice(0, 120);
  const chinelo = String(body.chinelo || "").trim().slice(0, 10);
  if (!nome || !isEmail(email) || !isChinelo(chinelo)) return null;
  return { nome, email, chinelo };
}

// Inscrição do participante
app.post("/api/inscricao", (req, res) => {
  const codigo = String(req.body.r || "");
  if (DB.pairs && !codigoValido(codigo)) return res.status(400).json({ erro: "O sorteio já foi realizado. Inscrições encerradas." });
  if (!inscricoesAbertas(codigo)) return res.status(400).json({ erro: `As inscrições foram encerradas em ${DATAS(codigo).inscricaoBR}.` });
  const pessoa = lerPessoa(req.body);
  if (!pessoa) return res.status(400).json({ erro: "Preencha nome, e-mail válido e número do chinelo (ex.: 38 ou 37/38)." });
  const { nome, email, chinelo } = pessoa;

  const existente = DB.participants.find((p) => p.email === email);
  if (existente) Object.assign(existente, { nome, chinelo });
  else DB.participants.push(novoParticipante(nome, email, chinelo));
  save();
  const d = DATAS(codigo);
  res.json({ ok: true, atualizado: !!existente, dataSorteio: d.dataBR, dataInscricao: d.inscricaoBR, dataEntrega: d.entregaBR });

  // confirmação por e-mail (não bloqueia a resposta)
  sendMail(email, "🙌 Amigo Havaiana – inscrição confirmada!",
    EMAILS.confirmacao({ nome, chinelo, ...DATAS(codigo), link: linkInscricao(req), obs: OBS() }))
    .catch((e) => console.error(`Falha ao enviar confirmação para ${email}: ${e.message}`));
});

// horário de São Paulo (UTC-3, sem horário de verão desde 2019)
app.get("/api/info", (req, res) => {
  const codigo = String(req.query.r || "");
  const c = CFG(), d = DATAS(codigo), reab = codigoValido(codigo);
  const fim = reab ? reabertura().ate : c.inscricaoAte;
  res.json({
    dataSorteio: d.dataBR,
    dataInscricao: d.inscricaoBR,
    dataEntrega: d.entregaBR,
    fimInscricaoISO: `${fim}T23:59:59-03:00`,
    sorteioISO: reab ? `${fim}T23:59:59-03:00` : `${c.drawDate}T${c.autoAtivo ? c.autoHora : "00:00"}:00-03:00`,
    inscricoesAbertas: inscricoesAbertas(codigo),
    encerrado: !!DB.pairs && !reab,
  });
});

/* ---------- área do organizador (login com cookie assinado) ---------- */
const SESSAO_HORAS = 12;
const SEGREDO = crypto.createHash("sha256").update("sessao:" + ADMIN_PASSWORD).digest();
const assinar = (exp) => crypto.createHmac("sha256", SEGREDO).update(String(exp)).digest("hex");
function sessaoValida(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)adm=(\d+)\.([a-f0-9]{64})/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return crypto.timingSafeEqual(Buffer.from(m[2], "hex"), Buffer.from(assinar(m[1]), "hex"));
}
const cookieSeguro = BASE_URL.startsWith("https://") ? "; Secure" : "";
function auth(req, res, next) {
  if (sessaoValida(req)) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ erro: "Sessão expirada. Entre novamente." });
  res.redirect("/login");
}

// limite de tentativas: 8 erros a cada 15 minutos por IP
const tentativas = new Map();
app.post("/api/login", (req, res) => {
  const ip = req.ip, agora = Date.now();
  const t = tentativas.get(ip);
  if (t && t.ate > agora && t.n >= 8) {
    const min = Math.ceil((t.ate - agora) / 60000);
    return res.status(429).json({ erro: `Muitas tentativas. Tente de novo em ${min} min.` });
  }
  const senha = String(req.body.senha || "");
  const ok = crypto.timingSafeEqual(
    crypto.createHash("sha256").update(senha).digest(),
    crypto.createHash("sha256").update(ADMIN_PASSWORD).digest());
  if (!ok) {
    const novo = t && t.ate > agora ? t : { n: 0, ate: agora + 15 * 60 * 1000 };
    novo.n++; tentativas.set(ip, novo);
    return res.status(401).json({ erro: "Senha incorreta." });
  }
  tentativas.delete(ip);
  const exp = agora + SESSAO_HORAS * 3600 * 1000;
  res.set("Set-Cookie", `adm=${exp}.${assinar(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSAO_HORAS * 3600}${cookieSeguro}`);
  res.json({ ok: true });
});
app.post("/api/logout", (req, res) => {
  res.set("Set-Cookie", `adm=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${cookieSeguro}`);
  res.json({ ok: true });
});
app.get("/login", (req, res) => sessaoValida(req) ? res.redirect("/admin") : res.sendFile(path.join(__dirname, "views", "login.html")));
app.get("/admin", auth, (req, res) => res.sendFile(path.join(__dirname, "views", "admin.html")));

app.get("/api/admin/estado", auth, (req, res) => {
  const c = CFG(), d = DATAS();
  const comPar = new Set(Object.keys(DB.pairs || {}));
  res.json({
    dataSorteio: d.dataBR,
    dataInscricao: reabertura() ? br(reabertura().ate) : d.inscricaoBR,
    dataEntrega: d.entregaBR,
    config: { drawDate: c.drawDate, inscricaoAte: c.inscricaoAte, entregaDate: c.entregaDate, autoAtivo: c.autoAtivo, autoHora: c.autoHora, obs: c.obs },
    link: linkInscricao(req),
    reabertura: reabertura() && { ate: reabertura().ate, ateBR: br(reabertura().ate), aberta: hojeSP() <= reabertura().ate },
    inscricoesAbertas: DB.pairs ? !!reabertura() && hojeSP() <= reabertura().ate : inscricoesAbertas(),
    liberado: isDrawDay(),
    auto: { ativo: c.autoAtivo, hora: c.autoHora },
    // entrou ou saiu gente depois do sorteio: precisa refazer
    desatualizado: !!DB.pairs && (DB.participants.length !== comPar.size || DB.participants.some((p) => !comPar.has(p.id))),
    modoTeste: MODO_TESTE,
    sorteadoEm: DB.sorteadoEm,
    rodada: DB.rodada || (DB.sorteadoEm ? 1 : 0),
    convites: DB.convites,
    // o resultado (quem tirou quem) NÃO é enviado para a tela
    participants: DB.participants.map(({ id, nome, email, chinelo, resultado, erro }) => ({ id, nome, email, chinelo, resultado, erro })),
  });
});

// Configurações editáveis pela tela (datas, horário, sorteio automático, observação)
const isData = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T12:00:00Z"));
app.put("/api/admin/config", auth, (req, res) => {
  const b = req.body || {};
  const c = {
    drawDate: String(b.drawDate || ""),
    inscricaoAte: String(b.inscricaoAte || ""),
    entregaDate: String(b.entregaDate || ""),
    autoAtivo: !!b.autoAtivo,
    autoHora: String(b.autoHora || ""),
    obs: String(b.obs ?? "").trim().slice(0, 300),
  };
  if (!isData(c.drawDate)) return res.status(400).json({ erro: "Informe a data do sorteio." });
  if (!isData(c.inscricaoAte)) return res.status(400).json({ erro: "Informe a data limite das inscrições." });
  if (c.inscricaoAte > c.drawDate) return res.status(400).json({ erro: "As inscrições precisam terminar até o dia do sorteio." });
  if (c.entregaDate && !isData(c.entregaDate)) return res.status(400).json({ erro: "Data de entrega inválida." });
  if (c.entregaDate && c.entregaDate < c.drawDate) return res.status(400).json({ erro: "A entrega precisa ser no dia do sorteio ou depois." });
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.autoHora)) return res.status(400).json({ erro: "Horário inválido (use HH:MM)." });
  DB.config = c;
  save();
  ultimoAviso = null;
  console.log(`[admin] Configuração salva: sorteio ${br(c.drawDate)}${c.autoAtivo ? " às " + c.autoHora : " (manual)"}, inscrições até ${br(c.inscricaoAte)}.`);
  res.json({ ok: true });
});

// Reabrir inscrições depois do sorteio: gera um link novo (código novo a cada vez)
app.post("/api/admin/reabrir", auth, (req, res) => {
  if (!DB.pairs) return res.status(400).json({ erro: "As inscrições ainda estão no prazo normal; use o link de sempre." });
  const ate = String((req.body || {}).ate || "");
  if (!isData(ate)) return res.status(400).json({ erro: "Escolha até quando valem as novas inscrições." });
  if (ate < hojeSP()) return res.status(400).json({ erro: "A data precisa ser hoje ou depois." });
  DB.reabertura = { codigo: crypto.randomBytes(5).toString("hex"), ate };
  save();
  console.log(`[admin] Inscrições reabertas até ${br(ate)} com link novo.`);
  res.json({ ok: true, link: linkInscricao(req) });
});
app.delete("/api/admin/reabrir", auth, (req, res) => {
  DB.reabertura = null;
  save();
  res.json({ ok: true });
});

// Inscritos: adicionar, editar e remover pela tela (inclusive depois do sorteio;
// se entrar ou sair alguém depois do sorteio, a tela pede para refazer).
app.post("/api/admin/participante", auth, (req, res) => {
  const pessoa = lerPessoa(req.body);
  if (!pessoa) return res.status(400).json({ erro: "Preencha nome, e-mail válido e número do chinelo (ex.: 38 ou 37/38)." });
  if (DB.participants.some((p) => p.email === pessoa.email)) return res.status(400).json({ erro: "Esse e-mail já está inscrito." });
  DB.participants.push(novoParticipante(pessoa.nome, pessoa.email, pessoa.chinelo));
  save();
  res.json({ ok: true });
});
app.put("/api/admin/participante/:id", auth, (req, res) => {
  const p = DB.participants.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ erro: "Participante não encontrado." });
  const pessoa = lerPessoa(req.body);
  if (!pessoa) return res.status(400).json({ erro: "Preencha nome, e-mail válido e número do chinelo (ex.: 38 ou 37/38)." });
  if (DB.participants.some((x) => x.id !== p.id && x.email === pessoa.email)) return res.status(400).json({ erro: "Esse e-mail já está inscrito." });
  Object.assign(p, pessoa);
  save();
  res.json({ ok: true });
});
app.delete("/api/admin/participante/:id", auth, (req, res) => {
  if (enviando) return res.status(409).json({ erro: "Envio em andamento." });
  DB.participants = DB.participants.filter((p) => p.id !== req.params.id);
  save();
  res.json({ ok: true });
});

// Envia convites com o link de inscrição
app.post("/api/admin/convites", auth, async (req, res) => {
  const emails = [...new Set(String(req.body.emails || "").split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(isEmail))];
  const resultado = [];
  for (const email of emails) {
    try {
      await sendMail(email, "💌 Você foi convidado(a) para o Amigo Havaiana!",
        EMAILS.convite({ ...DATAS(reabertura()?.codigo), link: linkInscricao(req), obs: OBS() }));
      DB.convites[email] = "enviado";
      resultado.push({ email, ok: true });
    } catch (e) {
      DB.convites[email] = "erro";
      resultado.push({ email, ok: false, erro: e.message });
    }
    save();
  }
  res.json({ resultado });
});

let enviando = false;
async function enviarResultados(somenteErros) {
  const byId = Object.fromEntries(DB.participants.map((p) => [p.id, p]));
  for (const p of DB.participants) {
    if (somenteErros ? p.resultado !== "erro" : p.resultado === "enviado") continue;
    const r = byId[DB.pairs[p.id]];
    if (!r) continue; // entrou ou saiu gente depois do sorteio: só refazendo
    try {
      const novo = (DB.rodada || 1) > 1 && !!p.recebeuAntes;
      await sendMail(p.email, novo ? "🔁 Amigo Havaiana – NOVO sorteio: este é o resultado que vale!" : "🥁 Amigo Havaiana – descubra quem você tirou!",
        EMAILS.resultado({ nome: p.nome, amigo: r.nome, chinelo: r.chinelo, ...DATAS(), obs: OBS(), novo }));
      p.resultado = "enviado"; p.erro = null;
    } catch (e) {
      p.resultado = "erro"; p.erro = e.message;
    }
    save();
  }
}

// Retorna mensagem de erro, ou null se sorteou e enviou.
async function sortearEEnviar() {
  if (DB.pairs) return "O sorteio já foi realizado.";
  if (!isDrawDay()) return `O sorteio só pode ser feito a partir de ${DATAS().dataBR}.`;
  if (DB.participants.length < 3) return "São necessários pelo menos 3 participantes.";
  if (enviando) return "Envio em andamento.";
  enviando = true;
  try {
    DB.pairs = drawPairs(DB.participants.map((p) => p.id));
    DB.sorteadoEm = new Date().toISOString();
    DB.rodada = 1;
    DB.participants.forEach((p) => { p.resultado = null; p.erro = null; });
    save();
    await enviarResultados(false);
  } finally { enviando = false; }
  return null;
}

app.post("/api/admin/sortear", auth, async (req, res) => {
  const erro = await sortearEEnviar();
  if (erro) return res.status(erro === "Envio em andamento." ? 409 : 400).json({ erro });
  res.json({ ok: true });
});

// Refaz o sorteio: novos pares com os inscritos atuais e reenvio para todos,
// avisando que o e-mail anterior deve ser desconsiderado.
app.post("/api/admin/refazer", auth, async (req, res) => {
  if (!DB.pairs) return res.status(400).json({ erro: "Ainda não houve sorteio para refazer." });
  if (DB.participants.length < 3) return res.status(400).json({ erro: "São necessários pelo menos 3 participantes." });
  if (enviando) return res.status(409).json({ erro: "Envio em andamento." });
  enviando = true;
  try {
    const ids = DB.participants.map((p) => p.id);
    const igual = (a, b) => ids.every((id) => a[id] === b?.[id]);
    let novos;
    // evita, quando possível, repetir exatamente o mesmo resultado
    for (let i = 0; i < 50; i++) { novos = drawPairs(ids); if (!igual(novos, DB.pairs)) break; }
    DB.pairs = novos;
    DB.sorteadoEm = new Date().toISOString();
    DB.rodada = (DB.rodada || 1) + 1;
    DB.reabertura = null; // novo sorteio feito: o link novo fecha
    DB.participants.forEach((p) => {
      p.recebeuAntes = p.recebeuAntes || p.resultado === "enviado";
      p.resultado = null; p.erro = null;
    });
    save();
    console.log(`[admin] Sorteio refeito (rodada ${DB.rodada}).`);
    await enviarResultados(false);
  } finally { enviando = false; }
  res.json({ ok: true });
});

/* ---------- sorteio automático no dia ---------- */
// Com o sorteio automático ligado (padrão), o servidor sorteia e envia sozinho a partir
// da data do sorteio, no horário configurado (São Paulo). O servidor precisa estar ligado.
function horaSP() {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
}
let ultimoAviso = null;
let ultimaRetentativa = 0;
async function verificarAuto() {
  // Se algum resultado falhou (ex.: Microsoft fora do ar), tenta de novo a cada 10 min.
  if (DB.pairs && !enviando && DB.participants.some((p) => p.resultado === "erro") && Date.now() - ultimaRetentativa > 10 * 60 * 1000) {
    ultimaRetentativa = Date.now();
    enviando = true;
    try { await enviarResultados(true); } finally { enviando = false; }
    const faltam = DB.participants.filter((p) => p.resultado === "erro").length;
    console.log(faltam ? `[auto] Reenvio: ainda ${faltam} com erro, nova tentativa em 10 min.` : "[auto] Reenvio: todos os resultados enviados.");
    return;
  }
  const c = CFG();
  if (!c.autoAtivo || DB.pairs || enviando || !isDrawDay()) return;
  if (hojeSP() === c.drawDate && horaSP() < c.autoHora) return;
  const erro = await sortearEEnviar();
  const msg = erro ? `[auto] Sorteio não realizado: ${erro}` : "[auto] Sorteio realizado e resultados enviados.";
  if (msg !== ultimoAviso) console.log(msg);
  ultimoAviso = msg;
}
setInterval(() => verificarAuto().catch((e) => console.error("[auto]", e)), 60 * 1000);
setTimeout(() => verificarAuto().catch((e) => console.error("[auto]", e)), 3000);

app.post("/api/admin/reenviar", auth, async (req, res) => {
  if (!DB.pairs) return res.status(400).json({ erro: "Sorteio ainda não realizado." });
  if (enviando) return res.status(409).json({ erro: "Envio em andamento." });
  enviando = true;
  try { await enviarResultados(true); } finally { enviando = false; }
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Amigo Secreto rodando em ${BASE_URL} (porta ${PORT}). Admin: ${BASE_URL}/admin`);
  console.log(`Dados em: ${DATA_FILE}`);
  const c = CFG(), d = DATAS();
  console.log(`Inscrições até ${d.inscricaoBR}.` + (d.entregaBR ? ` Entrega: ${d.entregaBR}.` : ""));
  console.log(c.autoAtivo ? `Sorteio automático: ${d.dataBR} às ${c.autoHora} (São Paulo).` : "Sorteio automático desligado (use o botão no /admin).");
  if (MODO_TESTE) console.log("MODO TESTE: sem SMTP_HOST, os e-mails só aparecem aqui no console.");
});
