import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import http from 'http';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';

const BASE_SESSION_DIR = './sessions';
const REACTION_EMOJI = '👽';

// Anti-ban & cleanup settings
const MIN_DELAY_MS = 2500;                  // Minimum wait before reacting (2.5 seconds)
const MAX_DELAY_MS = 6000;                  // Maximum wait before reacting (6 seconds)
const CHAT_COOLDOWN_MS = 30000;             // Only react once every 30 seconds per chat
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Clean database/memory every 30 minutes

const allCooldownMaps = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomDelay = () => Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;

function restoreSession(botNumber, sessionId) {
    const sessionDir = path.join(BASE_SESSION_DIR, `bot_${botNumber}`);

    if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
    }

    const credsPath = path.join(sessionDir, 'creds.json');

    if (!fs.existsSync(credsPath)) {
        try {
            const cleanBase64 = sessionId.includes(';;;') ? sessionId.split(';;;')[1] : sessionId;
            const decodedCreds = Buffer.from(cleanBase64, 'base64').toString('utf-8');
            JSON.parse(decodedCreds);
            fs.writeFileSync(credsPath, decodedCreds);
            console.log(`[Bot #${botNumber}] ✅ Session restored from SESSION_ID_${botNumber}`);
        } catch (err) {
            console.error(`[Bot #${botNumber}] ❌ Failed to decode SESSION_ID_${botNumber}:`, err.message);
            return null;
        }
    }

    return sessionDir;
}

function startDatabaseCleanup() {
    setInterval(() => {
        const now = Date.now();
        let clearedRamEntries = 0;
        let deletedDiskFiles = 0;

        for (const map of allCooldownMaps) {
            for (const [jid, timestamp] of map.entries()) {
                if (now - timestamp > CLEANUP_INTERVAL_MS) {
                    map.delete(jid);
                    clearedRamEntries++;
                }
            }
        }

        if (fs.existsSync(BASE_SESSION_DIR)) {
            const botFolders = fs.readdirSync(BASE_SESSION_DIR);
            for (const folder of botFolders) {
                const folderPath = path.join(BASE_SESSION_DIR, folder);
                if (!fs.statSync(folderPath).isDirectory()) continue;

                const files = fs.readdirSync(folderPath);
                for (const file of files) {
                    if (file === 'creds.json') continue;

                    const filePath = path.join(folderPath, file);
                    const stats = fs.statSync(filePath);
                    if (now - stats.mtimeMs > CLEANUP_INTERVAL_MS) {
                        fs.unlinkSync(filePath);
                        deletedDiskFiles++;
                    }
                }
            }
        }

        console.log(`🧹 [30-Min Cleanup] Freed ${clearedRamEntries} RAM entries & ${deletedDiskFiles} temp session files.`);
    }, CLEANUP_INTERVAL_MS);
}

async function startBotInstance(botNumber, sessionId) {
    const sessionDir = restoreSession(botNumber, sessionId);
    if (!sessionDir) return;

    const lastReactionTime = new Map();
    allCooldownMaps.push(lastReactionTime);

    // Tracks the exact timestamp when this bot came online (blocks offline backlog)
    let onlineSince = Date.now();
    // Serial queue so multiple simultaneous DMs are reacted to one by one, never in a burst
    let reactionQueue = Promise.resolve();

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.windows('Chrome'),
        markOnlineOnConnect: false,
        // Avoid downloading full offline message history on startup
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`[Bot #${botNumber}] Connection closed. Reconnecting:`, shouldReconnect);
            if (shouldReconnect) {
                setTimeout(() => startBotInstance(botNumber, sessionId), 5000);
            } else {
                console.log(`[Bot #${botNumber}] ❌ Logged out. Update SESSION_ID_${botNumber} in .env and delete ${sessionDir}.`);
            }
        } else if (connection === 'open') {
            // Reset timestamp to right now so everything received while offline is ignored
            onlineSince = Date.now();
            console.log(`[Bot #${botNumber}] ✅ Online! Ignoring offline backlog & reacting to new DMs with ${REACTION_EMOJI}`);
        }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
        // 'append' is offline history sync; only process live 'notify' events
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (!msg.message) continue;
            if (msg.key.fromMe) continue;
            if (msg.message.reactionMessage || msg.message.protocolMessage) continue;

            // Convert WhatsApp's Unix timestamp (seconds) to milliseconds
            const msgTimestamp = Number(msg.messageTimestamp) * 1000;

            // Skip any message sent before the bot came online
            if (!msgTimestamp || msgTimestamp < onlineSince) {
                continue;
            }

            const remoteJid = msg.key.remoteJid;
            const isDM = remoteJid.endsWith('@s.whatsapp.net') || remoteJid.endsWith('@lid');
            if (!isDM) continue;

            // Enforce per-chat cooldown
            const now = Date.now();
            const lastTime = lastReactionTime.get(remoteJid) || 0;
            if (now - lastTime < CHAT_COOLDOWN_MS) {
                continue;
            }
            lastReactionTime.set(remoteJid, now);

            // Queue reactions sequentially so multiple incoming DMs never fire at once
            reactionQueue = reactionQueue.then(async () => {
                const delay = getRandomDelay();
                await sleep(delay);

                try {
                    await sock.sendMessage(remoteJid, {
                        react: {
                            text: REACTION_EMOJI,
                            key: msg.key
                        }
                    });
                    console.log(`[Bot #${botNumber}] Reacted with ${REACTION_EMOJI} to ${remoteJid} after ${(delay / 1000).toFixed(1)}s`);
                } catch (error) {
                    console.error(`[Bot #${botNumber}] Failed to send reaction:`, error.message);
                }
            });
        }
    });
}

async function startAllBots() {
    const botEntries = Object.entries(process.env)
        .filter(([key, value]) => /^SESSION_ID_\d+$/.test(key) && value && value.trim() !== '')
        .sort(([keyA], [keyB]) => {
            const numA = parseInt(keyA.split('_')[2], 10);
            const numB = parseInt(keyB.split('_')[2], 10);
            return numA - numB;
        });

    if (botEntries.length === 0) {
        console.error('❌ No valid SESSION_ID_1, SESSION_ID_2, etc. found in your environment variables.');
        process.exit(1);
    }

    console.log(`🚀 Found ${botEntries.length} bot session(s). Starting up...`);
    startDatabaseCleanup();

    for (const [key, sessionId] of botEntries) {
        const botNumber = key.split('_')[2];
        await startBotInstance(botNumber, sessionId.trim());
        await sleep(3000);
    }
}

const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Multi-Bot Auto-Reactor is running!');
}).listen(PORT, () => {
    console.log(`🌐 Health check server listening on port ${PORT}`);
});

startAllBots();

