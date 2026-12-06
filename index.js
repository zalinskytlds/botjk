import 'dotenv/config';
import fs from "fs";
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason } from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import express from "express";
import QRCode from "qrcode";
import pino from "pino";
// Importando as funções de tratamento e os configuradores de eventos
import { tratarMensagemLavanderia, configurarEventosGrupo as eventosLavanderia } from "./lavanderia.js";
import { tratarMensagemEncomendas, configurarEventosEncomendas } from "./encomendas.js";
import { registrarMensagemGrupo } from "./logger.js"; // 👈 Importa o novo módulo de log

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const AUTH_DIR = "auth_info_jk";
let ultimoQR = null;
let statusConexao = "Iniciando...";
let sock = null;
let reconectando = false;
let conexaoEmAndamento = false;

const obterGrupos = (envVar) => new Set(process.env[envVar]?.split(",").map(id => id.trim()).filter(id => id) || []);

function agendarReconexao(delayMs = 3000) {
    if (reconectando) return;
    reconectando = true;
    console.log(`⏳ Agendando nova tentativa de conexão em ${delayMs / 1000}s...`);
    setTimeout(() => {
        reconectando = false;
        conectarWhatsApp();
    }, delayMs);
}

app.get("/", async (req, res) => {
    if (statusConexao === "Conectado") {
        return res.send("<h1>✅ JK Online!</h1>");
    }
    if (!ultimoQR) {
        return res.send(`<h1>⏳ ${statusConexao || "Gerando QR..."}</h1><script>setTimeout(()=>location.reload(),5000)</script>`);
    }
    try {
        const qrImage = await QRCode.toDataURL(ultimoQR);
        res.send(`<h1>🔗 Conectar WhatsApp JK</h1><img src="${qrImage}" width="300"/><script>setTimeout(()=>location.reload(),20000)</script>`);
    } catch (err) {
        console.error("❌ Erro ao renderizar QR Code:", err);
        res.status(500).send("<h1>❌ Erro ao gerar imagem do QR Code</h1><script>setTimeout(()=>location.reload(),5000)</script>");
    }
});

app.post("/aviso-lavanderia", async (req, res) => {
    const { jid, grupo, mensagem } = req.body;
    if (!sock || statusConexao !== "Conectado") return res.status(500).send("Bot deslogado");
    try {
        if (jid && jid !== "admin") {
            await sock.sendMessage(grupo, {
                text: `@${jid.split('@')[0]} ${mensagem}`,
                mentions: [jid]
            });
        } else {
            await sock.sendMessage(grupo, { text: mensagem });
        }
        res.status(200).send("OK");
    } catch (err) {
        console.error("❌ Erro ao enviar aviso automático:", err);
        res.status(500).send("Erro");
    }
});

async function obterVersaoWhatsApp() {
    try {
        const { version, isLatest } = await Promise.race([
            fetchLatestBaileysVersion(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout ao buscar versão do Baileys")), 8000))
        ]);
        console.log(`📦 Versão WA obtida: ${version.join(".")} (isLatest: ${isLatest})`);
        return version;
    } catch (err) {
        console.warn("⚠️ Falha ao buscar versão mais recente, usando versão padrão:", err.message);
        return undefined; // Deixa o Baileys usar sua versão embutida
    }
}

async function conectarWhatsApp() {
    if (conexaoEmAndamento) {
        console.log("⚠️ Já existe uma tentativa de conexão em andamento. Ignorando chamada duplicada.");
        return;
    }
    conexaoEmAndamento = true;

    try {
        statusConexao = "Gerando QR...";
        console.log("🔄 [1/4] Iniciando conexão com WhatsApp...");

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        console.log("🔐 [2/4] Estado de autenticação carregado.");

        const version = await obterVersaoWhatsApp();
        console.log("⚙️ [3/4] Criando socket do Baileys...");

        const socketAtual = makeWASocket({
            ...(version ? { version } : {}),
            auth: state,
            logger: pino({ level: "warn" }),
            browser: ["JK Universitário", "Chrome", "1.0.0"],
            markOnlineOnConnect: true
        });

        sock = socketAtual;
        conexaoEmAndamento = false;

        socketAtual.ev.on("creds.update", saveCreds);

        socketAtual.ev.on("connection.update", (update) => {
            if (sock !== socketAtual) return; // Ignora eventos de sockets antigos

            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                ultimoQR = qr;
                statusConexao = "Aguardando leitura do QR Code";
                console.log("📱 [4/4] QR Code gerado! Acesse a URL do servidor para escanear.");
            }

            if (connection === "connecting") {
                statusConexao = "Conectando ao WhatsApp...";
                console.log("🔌 Conectando ao WhatsApp...");
            }

            if (connection === "close") {
                ultimoQR = null;
                const motivo = new Boom(lastDisconnect?.error)?.output?.statusCode;
                const mensagemErro = lastDisconnect?.error?.message || "Sem detalhes";
                console.log(`❌ Conexão fechada. Motivo: ${motivo} | Detalhes: ${mensagemErro}`);

                if (motivo === DisconnectReason.loggedOut) {
                    console.log("🧹 Sessão deslogada (loggedOut). Removendo pasta de autenticação...");
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                    statusConexao = "Sessão expirada - Gerando novo QR...";
                    agendarReconexao(3000);
                } else {
                    statusConexao = "Reconectando...";
                    agendarReconexao(3000);
                }
            } else if (connection === "open") {
                ultimoQR = null;
                statusConexao = "Conectado";
                console.log("✅✅ WHATSAPP CONECTADO!");
            }
        });

        // --- CONFIGURAÇÃO DE EVENTOS DE GRUPO (ENTRADA/SAÍDA) ---
        try {
            eventosLavanderia(socketAtual);
            configurarEventosEncomendas(socketAtual);
        } catch (err) {
            console.error("⚠️ Erro ao configurar eventos de grupo nos módulos:", err);
        }

        socketAtual.ev.on("messages.upsert", async ({ messages }) => {
            if (sock !== socketAtual) return;

            const msg = messages?.[0];
            if (!msg?.message) return;

            const jid = msg.key.remoteJid;

            // 🛡️ PROTEÇÃO: Ignora mensagens LID ou chats que não sejam mensagens válidas
            if (!jid || jid.includes('@lid')) return;

            const nomeMorador = msg.pushName || "Morador Desconhecido";
            const listaLavanderia = obterGrupos("GRUPOS_LAVANDERIA");
            const listaEncomendas = obterGrupos("GRUPOS_ENCOMENDAS");

            // 💬 REGISTA AUTOMATICAMENTE NA PLANILHA (Tanto as mensagens do morador quanto as respostas do bot)
            if (listaLavanderia.has(jid)) {
                registrarMensagemGrupo(msg, nomeMorador);
            }

            // 🛡️ BLOQUEIO DE RESPOSTA INTERNA: Impede que o bot responda às suas próprias mensagens
            if (msg.key.fromMe) return;

            const textoChat = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || "").trim().toLowerCase();

            // Ignora se a mensagem veio sem nenhum texto
            if (!textoChat) return;

            console.log(`📩 [MENSAGEM RECEBIDA] De: ${jid} | Texto: "${textoChat}"`);

            try {
                if (textoChat === "teste") return await socketAtual.sendMessage(jid, { text: "Teste realizado com sucesso! 😎" });

                // 🧺 MÓDULO LAVANDERIA: Apenas nos grupos estritos da lista GRUPOS_LAVANDERIA
                if (listaLavanderia.has(jid)) {
                    console.log("🧺 [LAVANDERIA] Encaminhando mensagem para o módulo...");
                    await tratarMensagemLavanderia(socketAtual, msg, jid);
                }
                // 📦 MÓDULO ENCOMENDAS: Apenas nos grupos estritos da lista GRUPOS_ENCOMENDAS
                else if (listaEncomendas.has(jid)) {
                    console.log("📦 [ENCOMENDAS] Encaminhando mensagem para o módulo...");
                    await tratarMensagemEncomendas(socketAtual, msg, jid);
                } else {
                    console.log(`⚠️ [AVISO] O grupo ${jid} não está cadastrado nas listas.`);
                }
            } catch (err) {
                console.error("❌ Erro no processamento da mensagem:", err);
            }
        });
    } catch (err) {
        conexaoEmAndamento = false;
        console.error("🔥 Erro fatal ao iniciar WhatsApp:", err);
        statusConexao = "Erro ao iniciar - Tentando novamente...";
        agendarReconexao(5000);
    }
}

app.listen(PORT, "0.0.0.0", () => {
    console.log(`🌐 Servidor na porta ${PORT}`);
    conectarWhatsApp();
});
