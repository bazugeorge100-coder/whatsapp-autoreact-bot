import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import http from 'http';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers,
    downloadContentFromMessage
} from '@whiskeysockets/baileys';
import pino from 'pino';

const BASE_SESSION_DIR = './sessions';
const TEMP_MEDIA_DIR = './temp_media';
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20MB safety cap

const DEFAULT_REACTION_EMOJI = '👽';
const PREFIX = '🔥';

// Timing & 30-minute cleanup settings
const MIN_DELAY_MS = 1200;                  // 1.2s min reaction delay
const MAX_DELAY_MS = 2800;                  // 2.8s max reaction delay
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Free RAM & temp files every 30 minutes

const allMessageStores = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomDelay = () => Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;

// Recursively strip WhatsApp wrapper layers (ephemeral, edited, documentWithCaption)
function unwrapMessage(message) {
    let current = message;
    while (current) {
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
        } else if (current.editedMessage?.message) {
            current = current.editedMessage.message;
        } else if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }
    return current;
}

function extractText(message) {
    if (!message) return null;
    const unwrapped = unwrapMessage(message);
    const content = unwrapped?.protocolMessage?.editedMessage || unwrapped;

    return (
        content?.conversation ||
        content?.extendedTextMessage?.text ||
        content?.imageMessage?.caption ||
        content?.videoMessage?.caption ||
        content?.documentMessage?.caption ||
        null
    );
}

// Extract the message ID of the message you replied/quoted to
function getQuotedMessageId(message) {
    if (!message) return null;
    const content = unwrapMessage(message);
    return (
        content?.extendedTextMessage?.contextInfo?.stanzaId ||
        content?.contextInfo?.stanzaId ||
        null
    );
}

// Cache incoming DM media (<20MB) so Auto-AntiDelete can recover deleted files
async function cacheIncomingMedia(message, msgId) {
    if (!message || !msgId) return null;

    const content = unwrapMessage(message);
    if (!content) return null;

    const mediaMap = {
        imageMessage: { type: 'image', ext: 'jpg' },
        videoMessage: { type: 'video', ext: 'mp4' },
        audioMessage: { type: 'audio', ext: 'ogg' },
        stickerMessage: { type: 'sticker', ext: 'webp' },
        documentMessage: { type: 'document', ext: 'bin' }
    };

    for (const [key, info] of Object.entries(mediaMap)) {
        const mediaObj = content[key];
        if (!mediaObj) continue;

        const fileLength = Number(mediaObj.fileLength || 0);
        if (fileLength > MAX_MEDIA_BYTES) return null;

        try {
            if (!fs.existsSync(TEMP_MEDIA_DIR)) {
                fs.mkdirSync(TEMP_MEDIA_DIR, { recursive: true });
            }

            const stream = await downloadContentFromMessage(mediaObj, info.type);
            const chunks = [];
            let totalBytes = 0;

            for await (const chunk of stream) {
                totalBytes += chunk.length;
                if (totalBytes > MAX_MEDIA_BYTES) return null;
                chunks.push(chunk);
            }

            if (chunks.length === 0) return null;

            const fileName = mediaObj.fileName || `${msgId}.${info.ext}`;
            const filePath = path.join(TEMP_MEDIA_DIR, `${msgId}_${fileName}`);
            fs.writeFileSync(filePath, Buffer.concat(chunks));

            console.log(`💾 Cached ${info.type} (${(totalBytes / 1024).toFixed(1)} KB) for ${msgId}`);

            return {
                mediaType: info.type,
                filePath,
                mimetype: mediaObj.mimetype || undefined,
                fileName: mediaObj.fileName || undefined,
                ptt: Boolean(mediaObj.ptt)
            };
        } catch (err) {
            console.error(`⚠️ Failed to cache ${info.type} (${msgId}):`, err.message);
            return null;
        }
    }
    return null;
}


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

// Automatically free RAM message cache and temporary files every 30 minutes
function startDatabaseCleanup() {
    setInterval(() => {
        const now = Date.now();
        let clearedMessages = 0;
        let deletedDiskFiles = 0;

        // 1. Clear RAM message store
        for (const store of allMessageStores) {
            for (const [msgId, data] of store.entries()) {
                if (now - data.timestamp > CLEANUP_INTERVAL_MS) {
                    store.delete(msgId);
                    clearedMessages++;
                }
            }
        }

        // 2. Delete old session pre-keys (keep creds.json)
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

        // 3. Delete cached media files older than 30 minutes
        if (fs.existsSync(TEMP_MEDIA_DIR)) {
            const mediaFiles = fs.readdirSync(TEMP_MEDIA_DIR);
            for (const file of mediaFiles) {
                const filePath = path.join(TEMP_MEDIA_DIR, file);
                const stats = fs.statSync(filePath);
                if (now - stats.mtimeMs > CLEANUP_INTERVAL_MS) {
                    fs.unlinkSync(filePath);
                    deletedDiskFiles++;
                }
            }
        }

        console.log(`🧹 [30-Min Cleanup] Freed ${clearedMessages} cached messages & ${deletedDiskFiles} temp files.`);
    }, CLEANUP_INTERVAL_MS);
}



async function startBotInstance(botNumber, sessionId) {
    const sessionDir = restoreSession(botNumber, sessionId);
    if (!sessionDir) return;

    let onlineSince = Date.now();
    let reactionQueue = Promise.resolve();
    let keepAliveTimer = null;

    // Bot runtime settings
    let autoStatusEnabled = false; // OFF initially
    let currentReactionEmoji = DEFAULT_REACTION_EMOJI;
    const viewedStatuses = new Set();

    // Stores original + edited versions of messages (auto-cleared every 30 mins)
    const messageStore = new Map();
    allMessageStores.push(messageStore);

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.windows('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            if (keepAliveTimer) clearInterval(keepAliveTimer);

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`[Bot #${botNumber}] Connection closed. Reconnecting:`, shouldReconnect);
            if (shouldReconnect) {
                setTimeout(() => startBotInstance(botNumber, sessionId), 5000);
            } else {
                console.log(`[Bot #${botNumber}] ❌ Logged out. Update SESSION_ID_${botNumber} in .env and delete ${sessionDir}.`);
            }
        } else if (connection === 'open') {
            onlineSince = Date.now();
            console.log(`[Bot #${botNumber}] ✅ Online! Auto-React (${currentReactionEmoji}), ${PREFIX}menu & Auto-Status (OFF) ready.`);

            // Keep WhatsApp WebSocket alive so it doesn't silently stall
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            keepAliveTimer = setInterval(() => {
                sock.sendPresenceUpdate('unavailable').catch(() => {});
            }, 15 * 60 * 1000);
        }
    });

    // Silently record edits in memory so you can reveal them on demand
    function recordEdit(msgId, editedProtoMsg) {
        const saved = messageStore.get(msgId);
        if (!saved) return;

        saved.edited = true;
        const newText = extractText(editedProtoMsg);
        if (newText && saved.versions[saved.versions.length - 1] !== newText) {
            saved.versions.push(newText);
        }
        console.log(`[Bot #${botNumber}] 🕵️ Logged edit for message ${msgId}`);
    }


    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // Listen to both 'notify' and 'append' so no status updates are ever skipped
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const remoteJid = msg.key.remoteJid;
            if (!remoteJid) continue;

            // 0. Auto-View & Auto-Like WhatsApp Status (OFF initially, silent—no DM notifications)
            if (remoteJid === 'status@broadcast') {
                if (!autoStatusEnabled || msg.key.fromMe) continue;

                const statusId = msg.key.id;
                if (statusId && viewedStatuses.has(statusId)) continue;

                const msgTimestamp = Number(msg.messageTimestamp) * 1000;
                if (!msgTimestamp || msgTimestamp < onlineSince) continue;

                const statusParticipant =
                    msg.key.participant ||
                    msg.key.participantAlt ||
                    msg.participant;

                if (statusParticipant) {
                    if (statusId) {
                        viewedStatuses.add(statusId);
                        if (viewedStatuses.size > 500) {
                            const firstKey = viewedStatuses.values().next().value;
                            viewedStatuses.delete(firstKey);
                        }
                    }

                    reactionQueue = reactionQueue.then(async () => {
                        const delay = getRandomDelay();
                        await sleep(delay);

                        try {
                            // 1. Mark status as viewed (removes green circle)
                            await sock.readMessages([msg.key]);

                            // 2. React with green heart
                            await sock.sendMessage(
                                'status@broadcast',
                                {
                                    react: {
                                        text: '💚',
                                        key: msg.key
                                    }
                                },
                                {
                                    statusJidList: [statusParticipant]
                                }
                            );

                            console.log(`[Bot #${botNumber}] 👀 Viewed & 💚 Liked status from ${statusParticipant}`);
                        } catch (err) {
                            console.error(`[Bot #${botNumber}] ⚠️ Status view/like error:`, err.message);
                        }
                    });
                }
                continue;
            }

            // Only process real-time 'notify' events for regular chats
            if (type !== 'notify') continue;

            const isDM = remoteJid.endsWith('@s.whatsapp.net') || remoteJid.endsWith('@lid');



            // 1A. Intercept incoming edit packets silently (all Baileys v7 formats)
            const editedWrapper = msg.message.editedMessage?.message?.protocolMessage;
            const protocolMsg = msg.message.protocolMessage || editedWrapper;
            const isEditPacket =
                protocolMsg &&
                (protocolMsg.type === 14 || protocolMsg.type === 'MESSAGE_EDIT') &&
                protocolMsg.key?.id;

            if (isEditPacket) {
                recordEdit(protocolMsg.key.id, protocolMsg.editedMessage);
                continue;
            }

            // 1B. Auto-recover deleted text & media with "Deleted by:" name
            const isDeletePacket =
                protocolMsg &&
                (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE') &&
                protocolMsg.key?.id;

            if (isDeletePacket) {
                const deletedId = protocolMsg.key.id;
                const saved = messageStore.get(deletedId);

                if (saved) {
                    const displayName = msg.pushName?.trim() || saved.senderName;
                    const senderLabel = displayName || 'Unknown';

                    const finalDeletedText = saved.versions[saved.versions.length - 1];
                    const wasEdited = saved.edited || saved.versions.length > 1;
                    const editNote = wasEdited && saved.versions[0] ? `\n_(Originally: ${saved.versions[0]})_` : '';
                    const deletedByLine = `\n_Deleted by: ${senderLabel}_`;

                    try {
                        if (saved.media && fs.existsSync(saved.media.filePath)) {
                            const buffer = fs.readFileSync(saved.media.filePath);
                            const captionText = finalDeletedText
                                ? `🗑️ *Deleted Media:*\n${finalDeletedText}${editNote}${deletedByLine}`
                                : `🗑️ *Deleted Media*${deletedByLine}`;

                            const payload = { [saved.media.mediaType]: buffer };
                            if (saved.media.mediaType === 'image' || saved.media.mediaType === 'video') {
                                payload.caption = captionText;
                            } else if (saved.media.mediaType === 'audio') {
                                payload.mimetype = saved.media.mimetype || 'audio/ogg; codecs=opus';
                                payload.ptt = saved.media.ptt;
                            } else if (saved.media.mediaType === 'document') {
                                payload.mimetype = saved.media.mimetype || 'application/octet-stream';
                                payload.fileName = saved.media.fileName || 'deleted_file';
                                payload.caption = captionText;
                            }

                            await sock.sendMessage(remoteJid, payload);

                            // Audio & stickers don't support captions, so send a quick follow-up tag
                            if (saved.media.mediaType === 'audio' || saved.media.mediaType === 'sticker') {
                                const mediaLabel = saved.media.mediaType === 'audio' ? 'voice note / audio' : 'sticker';
                                await sock.sendMessage(remoteJid, {
                                    text: `🗑️ _Deleted ${mediaLabel} — Deleted by: ${senderLabel}_`
                                });
                            }
                        } else if (finalDeletedText) {
                            await sock.sendMessage(remoteJid, {
                                text: `🗑️ *Deleted Message:*\n${finalDeletedText}${editNote}${deletedByLine}`
                            });
                        }
                        console.log(`[Bot #${botNumber}] 🗑️ Auto-recovered deleted item in ${remoteJid} (by ${senderLabel})`);
                    } catch (err) {
                        console.error(`[Bot #${botNumber}] Failed to recover deleted item:`, err.message);
                    }
                }
                continue;
            }




                        // 2. Owner-only Commands (🔥menu, 🔥status on/off, 🔥emoji <emoji>, 🔥<emoji>, 🔥antiedit)
            const text = extractText(msg.message);
            if (msg.key.fromMe && text && text.trim().startsWith(PREFIX)) {
                const rawCmd = text.trim();
                const lowerCmd = rawCmd.toLowerCase();

                // 2A. 🔥menu
                if (lowerCmd === `${PREFIX}menu`) {
                    const menuText = [
                        `🤖 *BOT CONTROL MENU*`,
                        ``,
                        `• *${PREFIX}menu* — Show this command list`,
                        `• *${PREFIX}status on* — Turn Auto-Status View & 💚 Like ON`,
                        `• *${PREFIX}status off* — Turn Auto-Status View & Like OFF`,
                        `• *${PREFIX}emoji ❤️* (or *${PREFIX}❤️*) — Change DM auto-react emoji`,
                        `• *${PREFIX}antiedit* — Reply to an edited message to reveal original text`,
                        ``,
                        `📊 *Current Settings:*`,
                        `• *Auto-Status:* ${autoStatusEnabled ? '✅ ON' : '⏸️ OFF'}`,
                        `• *DM Reaction Emoji:* ${currentReactionEmoji}`,
                        `• *Auto-AntiDelete:* ✅ Active`
                    ].join('\n');

                    await sock.sendMessage(remoteJid, { text: menuText }, { quoted: msg });
                    continue;
                }

                // 2B. 🔥status on / off
                if (lowerCmd === `${PREFIX}status on` || lowerCmd === `${PREFIX}status off`) {
                    autoStatusEnabled = lowerCmd === `${PREFIX}status on`;
                    const stateLabel = autoStatusEnabled
                        ? '✅ *Auto-Status is now ON* (viewing & 💚 liking statuses).'
                        : '⏸️ *Auto-Status is now OFF* (statuses will stay unread with green rings).';

                    await sock.sendMessage(remoteJid, { text: stateLabel }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🔄 Auto-Status set to ${autoStatusEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2C. 🔥antiedit
                if (lowerCmd === `${PREFIX}antiedit`) {
                    const quotedId = getQuotedMessageId(msg.message);

                    if (!quotedId) {
                        await sock.sendMessage(remoteJid, {
                            text: `🔥 Reply directly to an edited message with *${PREFIX}antiedit* to see the original text.`
                        }, { quoted: msg });
                        continue;
                    }

                    const saved = messageStore.get(quotedId);
                    if (!saved) {
                        await sock.sendMessage(remoteJid, {
                            text: `🔥 Original message not found (it may have been sent before the bot came online or cleared after 30 mins).`
                        }, { quoted: msg });
                        continue;
                    }

                    const unwrappedCmd = unwrapMessage(msg.message);
                    const quotedMsgObj =
                        unwrappedCmd?.extendedTextMessage?.contextInfo?.quotedMessage ||
                        unwrappedCmd?.contextInfo?.quotedMessage;
                    const currentQuotedText = extractText(quotedMsgObj);

                    const wasEdited =
                        saved.edited ||
                        saved.versions.length > 1 ||
                        (currentQuotedText && currentQuotedText !== saved.versions[0]);

                    if (!wasEdited) {
                        await sock.sendMessage(remoteJid, {
                            text: `🔥 That message was never edited.\n*Message:* ${saved.versions[0]}`
                        }, { quoted: msg });
                        continue;
                    }

                    const originalText = saved.versions[0];
                    const replyLines = [`🕵️ *Original Message:*\n${originalText}`];

                    if (saved.versions.length > 2) {
                        const middleEdits = saved.versions.slice(1, -1).map((v, i) => `• Edit ${i + 1}: ${v}`);
                        replyLines.push(`\n*Previous Edits:*\n${middleEdits.join('\n')}`);
                    }

                    await sock.sendMessage(remoteJid, {
                        text: replyLines.join('\n')
                    }, { quoted: msg });
                    continue;
                }

                // 2D. 🔥emoji <emoji> OR 🔥<emoji> (change DM reaction emoji dynamically)
                const afterPrefix = rawCmd.slice(PREFIX.length).trim();
                const emojiCandidate = afterPrefix.toLowerCase().startsWith('emoji')
                    ? afterPrefix.slice(5).trim()
                    : afterPrefix;

                const emojiRegex = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*)$/u;
                if (emojiCandidate && emojiRegex.test(emojiCandidate)) {
                    currentReactionEmoji = emojiCandidate;
                    await sock.sendMessage(remoteJid, {
                        text: `✅ DM auto-reaction emoji updated to ${currentReactionEmoji}`
                    }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🎨 Reaction emoji changed to ${currentReactionEmoji}`);
                    continue;
                }
            }


                        // Ignore your own normal messages and reactions
            if (msg.key.fromMe) continue;
            if (msg.message.reactionMessage || protocolMsg) continue;
            if (!isDM) continue;

            // 3. Save incoming DM text & media (<20MB) for 🔥antiedit & auto-antidelete
            if (msg.key.id) {
                const cachedMedia = await cacheIncomingMedia(msg.message, msg.key.id);
                if (text || cachedMedia) {
                    messageStore.set(msg.key.id, {
                        versions: [text || ''],
                        edited: false,
                        media: cachedMedia,
                        senderName: msg.pushName?.trim() || null,
                        timestamp: Date.now()
                    });
                }
            }

            // 4. Skip offline backlog before reacting
            const msgTimestamp = Number(msg.messageTimestamp) * 1000;
            if (!msgTimestamp || msgTimestamp < onlineSince) continue;

            // 5. Auto-react to every incoming DM using currentReactionEmoji
            reactionQueue = reactionQueue.then(async () => {
                const delay = getRandomDelay();
                await sleep(delay);

                try {
                    await sock.sendMessage(remoteJid, {
                        react: {
                            text: currentReactionEmoji,
                            key: msg.key
                        }
                    });
                    console.log(`[Bot #${botNumber}] Reacted with ${currentReactionEmoji} to ${remoteJid} after ${(delay / 1000).toFixed(1)}s`);
                } catch (error) {
                    console.error(`[Bot #${botNumber}] Failed to send reaction:`, error.message);
                }
            });
        }
    });

    // Backup listener for edit updates delivered via messages.update
    sock.ev.on('messages.update', (updates) => {
        if (!Array.isArray(updates)) return;
        for (const { key, update } of updates) {
            if (update?.message && key?.id) {
                recordEdit(key.id, update.message);
            }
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
    res.end('Multi-Bot Auto-Reactor, Anti-Edit & Status Viewer is running!');
}).listen(PORT, () => {
    console.log(`🌐 Health check server listening on port ${PORT}`);
});

// Prevent unhandled socket errors from silently freezing the process
process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception:', err.message);
});
process.on('unhandledRejection', (err) => {
    console.error('⚠️ Unhandled Rejection:', err?.message || err);
});

// Self-ping every 10 minutes if RENDER_EXTERNAL_URL or APP_URL is set
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
if (PUBLIC_URL) {
    setInterval(() => {
        fetch(PUBLIC_URL).catch(() => {});
    }, 10 * 60 * 1000);
}

startAllBots();

            
    

            

