// ==================== PART 1 OF 15 ====================
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import http from 'http';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers,
    downloadContentFromMessage,
    downloadMediaMessage
} from '@whiskeysockets/baileys';
import pino from 'pino';

const BASE_SESSION_DIR = './sessions';
const BASE_TEMP_MEDIA_DIR = './temp_media';
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20MB safety cap

const BOT_OWNER_NAME = 'mr.hacker';
const DEFAULT_REACTION_EMOJI = '💀';
const DEFAULT_STATUS_EMOJI = '💚';
const PREFIX = '🔥';

// Timing & 30-minute cleanup settings
const MIN_DELAY_MS = 1200;                  // 1.2s min reaction delay
const MAX_DELAY_MS = 2800;                  // 2.8s max reaction delay
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Free RAM & temp files every 30 minutes

const allMessageStores = [];
const activeAccountJids = new Map(); // Tracks connected phone number per bot instance

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomDelay = () => Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;

//part2

// ==================== PART 2 OF 15 ====================
function normalizeNumber(jid) {
    if (!jid) return '';
    return jid.split(':')[0].split('@')[0].replace(/\D/g, '');
}

function formatUptime(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return days > 0
        ? `${days}d ${hours}h ${minutes}m ${seconds}s`
        : `${hours}h ${minutes}m ${seconds}s`;
}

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


//part3
// ==================== PART 3 OF 15 ====================
function getQuotedMessageId(message) {
    if (!message) return null;
    const content = unwrapMessage(message);
    return (
        content?.extendedTextMessage?.contextInfo?.stanzaId ||
        content?.contextInfo?.stanzaId ||
        null
    );
}

// Resolve target user JIDs from reply, @mention, or phone number argument
function resolveTargetJids(msg, argText) {
    const unwrapped = unwrapMessage(msg.message);
    const contextInfo = unwrapped?.extendedTextMessage?.contextInfo || unwrapped?.contextInfo;
    const targets = new Set();

    if (contextInfo?.mentionedJid?.length) {
        for (const jid of contextInfo.mentionedJid) {
            targets.add(jid);
        }
    }

    if (targets.size === 0 && contextInfo?.participant) {
        targets.add(contextInfo.participant);
    }

    if (targets.size === 0 && argText) {
        const parts = argText.split(/[\s,]+/);
        for (const part of parts) {
            const digits = part.replace(/\D/g, '');
            if (digits.length >= 7) {
                targets.add(`${digits}@s.whatsapp.net`);
            }
        }
    }

    return Array.from(targets);
}


//part4
// ==================== PART 4 OF 15 ====================
async function cacheIncomingMedia(message, msgId, botTempDir) {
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
            if (!fs.existsSync(botTempDir)) {
                fs.mkdirSync(botTempDir, { recursive: true });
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
            const filePath = path.join(botTempDir, `${msgId}_${fileName}`);
            fs.writeFileSync(filePath, Buffer.concat(chunks));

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



//part 5
// ==================== PART 5 OF 15 ====================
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

        // 3. Delete cached media files older than 30 minutes across all bot folders
        if (fs.existsSync(BASE_TEMP_MEDIA_DIR)) {
            const entries = fs.readdirSync(BASE_TEMP_MEDIA_DIR);
            for (const entry of entries) {
                const entryPath = path.join(BASE_TEMP_MEDIA_DIR, entry);
                const stats = fs.statSync(entryPath);

                if (stats.isDirectory()) {
                    for (const file of fs.readdirSync(entryPath)) {
                        const filePath = path.join(entryPath, file);
                        if (now - fs.statSync(filePath).mtimeMs > CLEANUP_INTERVAL_MS) {
                            fs.unlinkSync(filePath);
                            deletedDiskFiles++;
                        }
                    }
                } else if (now - stats.mtimeMs > CLEANUP_INTERVAL_MS) {
                    fs.unlinkSync(entryPath);
                    deletedDiskFiles++;
                }
            }
        }

        console.log(`🧹 [30-Min Cleanup] Freed ${clearedMessages} cached messages & ${deletedDiskFiles} temp files.`);
    }, CLEANUP_INTERVAL_MS);
}


//part6

// ==================== PART 6 OF 15 ====================
async function startBotInstance(botNumber, sessionId) {
    const sessionDir = restoreSession(botNumber, sessionId);
    if (!sessionDir) return;

    const botTempDir = path.join(BASE_TEMP_MEDIA_DIR, `bot_${botNumber}`);
    let onlineSince = Date.now();
    let reactionQueue = Promise.resolve();
    let keepAliveTimer = null;
    let myNumber = '';

    // Strictly isolated per-session runtime settings
    const settings = {
        botActive: true,                  // Master power switch (ON initially)
        ghostModeEnabled: false,          // Ghost mode (hides Online, typing/rec & blocks blue ticks)
        recordingIndicatorEnabled: false, // OFF initially (10s "recording audio...")
        typingIndicatorEnabled: false,    // OFF initially (10s "typing...")
        autoStatusEnabled: false,         // OFF initially (auto-view & like status)
        autoReactEnabled: false,          // OFF initially (DM auto-reactions)
        autoDeleteEnabled: true,          // ON initially (recover deleted messages)
        currentReactionEmoji: DEFAULT_REACTION_EMOJI,
        currentStatusEmoji: DEFAULT_STATUS_EMOJI
    };

    const botStartTime = Date.now();
    const viewedStatuses = new Set();
    const sentBotMessageIds = new Set(); // Prevents bot-to-bot / echo loops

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

    // Ghost Mode Interceptors: block 'available', 'composing', 'recording' & read receipts (blue ticks)
    const rawSendPresenceUpdate = sock.sendPresenceUpdate.bind(sock);
    sock.sendPresenceUpdate = async (type, toJid) => {
        if (settings.ghostModeEnabled && type !== 'unavailable') {
            return;
        }
        return rawSendPresenceUpdate(type, toJid);
    };

    const rawReadMessages = sock.readMessages.bind(sock);
    sock.readMessages = async (keys) => {
        if (settings.ghostModeEnabled) {
            return;
        }
        return rawReadMessages(keys);
    };

    // Helper to send a message, track its ID, and force offline presence if Ghost Mode is ON
    async function safeSendMessage(jid, content, options) {
        const sent = await sock.sendMessage(jid, content, options);
        if (sent?.key?.id) {
            sentBotMessageIds.add(sent.key.id);
            if (sentBotMessageIds.size > 500) {
                const oldest = sentBotMessageIds.values().next().value;
                sentBotMessageIds.delete(oldest);
            }
        }
        if (settings.ghostModeEnabled) {
            await rawSendPresenceUpdate('unavailable').catch(() => {});
        }
        return sent;
    }


    //part 7
// ==================== PART 7 OF 15 ====================
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            activeAccountJids.delete(botNumber);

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
            myNumber = normalizeNumber(sock.user?.id);

            // Warn if two SESSION_ID variables point to the exact same WhatsApp number
            for (const [otherBot, otherNum] of activeAccountJids.entries()) {
                if (otherBot !== botNumber && otherNum && otherNum === myNumber) {
                    console.error(`[Bot #${botNumber}] ⚠️ WARNING: Account ${myNumber} is already running on Bot #${otherBot}! Check your SESSION_ID_${botNumber} in .env.`);
                }
            }
            activeAccountJids.set(botNumber, myNumber);

            if (settings.ghostModeEnabled) {
                rawSendPresenceUpdate('unavailable').catch(() => {});
            }

            console.log(`[Bot #${botNumber}] ✅ Online (${myNumber})! Owner: ${BOT_OWNER_NAME} | Auto-React: OFF (${settings.currentReactionEmoji}) | ${PREFIX}menu ready.`);

            // Keep WhatsApp WebSocket alive so it doesn't silently stall
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            keepAliveTimer = setInterval(() => {
                rawSendPresenceUpdate('unavailable').catch(() => {});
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




    //part8
    
    // ==================== PART 8 OF 15 ====================
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // Listen to both 'notify' and 'append' so no status updates are ever skipped
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const remoteJid = msg.key.remoteJid;
            if (!remoteJid) continue;

            // Skip messages sent directly by this bot instance to avoid self-echo loops
            if (msg.key.id && sentBotMessageIds.has(msg.key.id)) continue;

            // Strict session ownership check: must be fromMe AND match this session's own number
            const rawSenderJid = msg.key.fromMe
                ? (sock.user?.id || '')
                : (msg.key.participant || msg.key.participantAlt || msg.participant || remoteJid);
            const senderNumber = normalizeNumber(rawSenderJid);
            const isOwnMessage = Boolean(msg.key.fromMe && (!myNumber || senderNumber === myNumber));

            // Master silence gate: if botActive is false, do nothing except listen for owner wake-up command
            if (!settings.botActive && !isOwnMessage) continue;

            // 0. Auto-View & Auto-Like WhatsApp Status (OFF initially, silent—no DM notifications)
            if (remoteJid === 'status@broadcast') {
                if (!settings.botActive || !settings.autoStatusEnabled || isOwnMessage) continue;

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
                            // 1. Mark status as viewed (automatically skipped if Ghost Mode is ON)
                            await sock.readMessages([msg.key]);

                            // 2. React with settings.currentStatusEmoji
                            await sock.sendMessage(
                                'status@broadcast',
                                {
                                    react: {
                                        text: settings.currentStatusEmoji,
                                        key: msg.key
                                    }
                                },
                                {
                                    statusJidList: [statusParticipant]
                                }
                            );

                            if (settings.ghostModeEnabled) {
                                await rawSendPresenceUpdate('unavailable').catch(() => {});
                            }

                            console.log(`[Bot #${botNumber}] 👀 Processed & ${settings.currentStatusEmoji} Liked status from ${statusParticipant}`);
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
            const isGroup = remoteJid.endsWith('@g.us');



            //part 9

            // ==================== PART 9 OF 15 ====================
            // 1A. Intercept incoming edit packets silently (all Baileys v7 formats)
            const editedWrapper = msg.message.editedMessage?.message?.protocolMessage;
            const protocolMsg = msg.message.protocolMessage || editedWrapper;
            const isEditPacket =
                protocolMsg &&
                (protocolMsg.type === 14 || protocolMsg.type === 'MESSAGE_EDIT') &&
                protocolMsg.key?.id;

            if (isEditPacket) {
                if (settings.botActive) {
                    recordEdit(protocolMsg.key.id, protocolMsg.editedMessage);
                }
                continue;
            }

            // 1B. Auto-recover deleted text & media with "Deleted by:" name
            const isDeletePacket =
                protocolMsg &&
                (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE') &&
                protocolMsg.key?.id;

            if (isDeletePacket) {
                if (!settings.botActive || !settings.autoDeleteEnabled) continue;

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

                            await safeSendMessage(remoteJid, payload);

                            // Audio & stickers don't support captions, so send a quick follow-up tag
                            if (saved.media.mediaType === 'audio' || saved.media.mediaType === 'sticker') {
                                const mediaLabel = saved.media.mediaType === 'audio' ? 'voice note / audio' : 'sticker';
                                await safeSendMessage(remoteJid, {
                                    text: `🗑️ _Deleted ${mediaLabel} — Deleted by: ${senderLabel}_`
                                });
                            }
                        } else if (finalDeletedText) {
                            await safeSendMessage(remoteJid, {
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


           // ==================== PART 10 OF 15 ====================
            const text = extractText(msg.message);

            // Check if the incoming sender is another active bot session on this server
            const isOtherActiveBot =
                !isOwnMessage &&
                senderNumber &&
                Array.from(activeAccountJids.values()).includes(senderNumber);

            // Public Command: 🔥menu (grouped into clean categories; skips double-reply between active bots)
            if (text && (settings.botActive || isOwnMessage) && !isOtherActiveBot) {
                const normalizedMenuCheck = text.trim().replace(/\s+/g, '').toLowerCase();
                if (normalizedMenuCheck === `${PREFIX}menu`) {
                    const menuText = [
                        `🤖 *BOT CONTROL MENU*`,
                        `👑 *Owner:* ${BOT_OWNER_NAME}`,
                        ``,
                        `🌐 *Public Commands:*`,
                        `• *${PREFIX}menu* — Show this command list`,
                        ``,
                        `📊 *Bot Info & Status:*`,
                        `• *${PREFIX}status* — Show full live bot status card`,
                        `• *${PREFIX}uptime* — Show bot running time`,
                        `• *${PREFIX}speed* / *${PREFIX}ping* — Check bot response speed`,
                        `• *${PREFIX}owner* — Show bot owner info`,
                        `• *${PREFIX}wake* — Ping Render server URL to keep awake`,
                        `• *${PREFIX}clear* — Wipe RAM message cache & temp media`,
                        ``,
                        `👥 *Group Admin Commands:*`,
                        `• *${PREFIX}add <number>* — Add member(s) to group`,
                        `• *${PREFIX}kick* — Remove member (reply, @mention, or number)`,
                        `• *${PREFIX}promote* — Make member a group admin`,
                        `• *${PREFIX}demote* — Remove admin role from member`,
                        `• *${PREFIX}close* — Lock group (only admins can send)`,
                        `• *${PREFIX}open* — Unlock group (everyone can send)`,
                        `• *${PREFIX}tagall* / *${PREFIX}hidetag <msg>* — Mention all members`,
                        ``,
                        `🔐 *Privacy & Automation:*`,
                        `• *${PREFIX}bot on / off* — Wake up or silence the bot`,
                        `• *${PREFIX}ghost on / off* — Ghost mode (hide Online & blue ticks)`,
                        `• *${PREFIX}rec on / off* — Toggle 10s "recording audio..." on DMs`,
                        `• *${PREFIX}typing on / off* — Toggle 10s "typing..." on DMs`,
                        `• *${PREFIX}status on / off* — Toggle Auto-Status View & Like`,
                        `• *${PREFIX}statusemoji ❤️* — Change status reaction emoji`,
                        `• *${PREFIX}react on / off* — Toggle DM auto-reactions`,
                        `• *${PREFIX}emoji 💀* (or *${PREFIX}💀*) — Change DM reaction emoji`,
                        `• *${PREFIX}antidelete on / off* — Toggle deleted message recovery`,
                        `• *${PREFIX}antiedit* — Reply to edited message to reveal original`,
                        `• *${PREFIX}save* — Reply to status photo/video to save it`,
                        `• *${PREFIX}pp* (or *${PREFIX}getpp*) — Download profile picture`,
                        `• *${PREFIX}hack* — Animated prank terminal`,
                        ``,
                        `📡 *Live Status (Bot #${botNumber}):*`,
                        `• *Bot Power:* ${settings.botActive ? '✅ ACTIVE' : '🔇 SILENT'}`,
                        `• *Ghost Mode:* ${settings.ghostModeEnabled ? '👻 ON' : '⏸️ OFF'}`,
                        `• *10s Recording:* ${settings.recordingIndicatorEnabled ? '🎙️ ON' : '⏸️ OFF'}`,
                        `• *10s Typing:* ${settings.typingIndicatorEnabled ? '⌨️ ON' : '⏸️ OFF'}`,
                        `• *Auto-Status:* ${settings.autoStatusEnabled ? '✅ ON' : '⏸️ OFF'} (${settings.currentStatusEmoji})`,
                        `• *DM Auto-React:* ${settings.autoReactEnabled ? '✅ ON' : '⏸️ OFF'} (${settings.currentReactionEmoji})`,
                        `• *Auto-AntiDelete:* ${settings.autoDeleteEnabled ? '✅ ON' : '⏸️ OFF'}`
                    ].join('\n');

                    await safeSendMessage(remoteJid, { text: menuText }, { quoted: msg });
                    continue;
                }
            }

            // 2. Owner-only Commands (strictly tied to isOwnMessage for this session)
            if (isOwnMessage && text && text.trim().startsWith(PREFIX)) {
                const rawCmd = text.trim();
                const lowerCmd = rawCmd.toLowerCase();
                const emojiRegex = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*)$/u;

                // 20. Master Switch: 🔥bot off / 🔥bot on (total silence)
                if (lowerCmd === `${PREFIX}bot off` || lowerCmd === `${PREFIX}bot on`) {
                    settings.botActive = lowerCmd === `${PREFIX}bot on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.botActive
                            ? `✅ *Bot #${botNumber} is now AWAKE* — all active features resumed.`
                            : `🔇 *Bot #${botNumber} is now COMPLETELY SILENT* — doing nothing until you type *${PREFIX}bot on*.`
                    }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🔌 Master switch set to ${settings.botActive ? 'ON' : 'OFF (SILENT)'}`);
                    continue;
                }



// ==================== PART 11 OF 15 ====================
                // 2A-1. 🔥status (Full Bot Status Card — distinct from 🔥status on/off)
                if (lowerCmd === `${PREFIX}status` || lowerCmd === `${PREFIX}botstatus` || lowerCmd === `${PREFIX}alive`) {
                    const start = Date.now();
                    const sentMsg = await safeSendMessage(remoteJid, { text: '📊 Checking bot status...' }, { quoted: msg });
                    const latency = Date.now() - start;
                    const uptimeStr = formatUptime(Date.now() - botStartTime);

                    const statusCard = [
                        `🤖 *BOT LIVE STATUS (Bot #${botNumber})*`,
                        ``,
                        `👑 *Owner:* ${BOT_OWNER_NAME}`,
                        `🔑 *Prefix:* ${PREFIX}`,
                        `⚡ *Speed:* ${latency}ms`,
                        `⏱️ *Uptime:* ${uptimeStr}`,
                        `📱 *Number:* +${myNumber || 'Connected'}`,
                        ``,
                        `⚙️ *Active Settings:*`,
                        `• *Power:* ${settings.botActive ? '✅ ACTIVE' : '🔇 SILENT'}`,
                        `• *Ghost Mode:* ${settings.ghostModeEnabled ? '👻 ON' : '⏸️ OFF'}`,
                        `• *DM Auto-React:* ${settings.autoReactEnabled ? '✅ ON' : '⏸️ OFF'} (${settings.currentReactionEmoji})`,
                        `• *Auto-Status:* ${settings.autoStatusEnabled ? '✅ ON' : '⏸️ OFF'} (${settings.currentStatusEmoji})`,
                        `• *Auto-AntiDelete:* ${settings.autoDeleteEnabled ? '✅ ON' : '⏸️ OFF'}`,
                        `• *10s Recording:* ${settings.recordingIndicatorEnabled ? '🎙️ ON' : '⏸️ OFF'}`,
                        `• *10s Typing:* ${settings.typingIndicatorEnabled ? '⌨️ ON' : '⏸️ OFF'}`
                    ].join('\n');

                    await safeSendMessage(remoteJid, { text: statusCard, edit: sentMsg.key });
                    continue;
                }

                // 2A-2. 🔥uptime (Running Time)
                if (lowerCmd === `${PREFIX}uptime`) {
                    const uptimeStr = formatUptime(Date.now() - botStartTime);
                    await safeSendMessage(remoteJid, {
                        text: `⏱️ *Bot #${botNumber} Uptime:* ${uptimeStr}`
                    }, { quoted: msg });
                    continue;
                }

                // 2A-3. 🔥speed & 🔥ping (Response Latency & Uptime)
                if (lowerCmd === `${PREFIX}speed` || lowerCmd === `${PREFIX}ping`) {
                    const start = Date.now();
                    const sentMsg = await safeSendMessage(remoteJid, { text: '⚡ Measuring speed...' }, { quoted: msg });
                    const latency = Date.now() - start;
                    const uptimeStr = formatUptime(Date.now() - botStartTime);

                    await safeSendMessage(remoteJid, {
                        text: `⚡ *Bot #${botNumber} Speed:* ${latency}ms\n⏱️ *Uptime:* ${uptimeStr}`,
                        edit: sentMsg.key
                    });
                    continue;
                }

                // 2A-4. 🔥owner (Bot Owner Info)
                if (lowerCmd === `${PREFIX}owner`) {
                    await safeSendMessage(remoteJid, {
                        text: `👑 *Bot Owner:* ${BOT_OWNER_NAME}\n🤖 *Session:* Bot #${botNumber} (+${myNumber || 'Connected'})`
                    }, { quoted: msg });
                    continue;
                }


                
            

// ==================== PART 12 OF 15 ====================
                // 2B-1. 🔥add, 🔥kick, 🔥promote, 🔥demote (Group Admin Member Actions)
                if (
                    lowerCmd === `${PREFIX}add` || lowerCmd.startsWith(`${PREFIX}add `) ||
                    lowerCmd === `${PREFIX}kick` || lowerCmd.startsWith(`${PREFIX}kick `) ||
                    lowerCmd === `${PREFIX}promote` || lowerCmd.startsWith(`${PREFIX}promote `) ||
                    lowerCmd === `${PREFIX}demote` || lowerCmd.startsWith(`${PREFIX}demote `)
                ) {
                    if (!isGroup) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Group admin commands can only be used inside a WhatsApp group.`
                        }, { quoted: msg });
                        continue;
                    }

                    const actionMatch = lowerCmd.match(new RegExp(`^${PREFIX}(add|kick|promote|demote)`));
                    const actionWord = actionMatch ? actionMatch[1] : '';
                    const argText = rawCmd.slice(`${PREFIX}${actionWord}`.length).trim();
                    const targetJids = resolveTargetJids(msg, argText);

                    if (targetJids.length === 0) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Reply to a user's message, *@mention* them, or provide a phone number (e.g., *${PREFIX}${actionWord} 2547XXXXXXXX*).`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const groupMetadata = await sock.groupMetadata(remoteJid);
                        const botParticipant = groupMetadata.participants.find(
                            (p) => normalizeNumber(p.id) === myNumber
                        );
                        const isBotAdmin = Boolean(botParticipant?.admin);

                        if (!isBotAdmin) {
                            await safeSendMessage(remoteJid, {
                                text: `⚠️ You must be a *Group Admin* to use *${PREFIX}${actionWord}*.`
                            }, { quoted: msg });
                            continue;
                        }

                        const baileyAction = actionWord === 'kick' ? 'remove' : actionWord;
                        await sock.groupParticipantsUpdate(remoteJid, targetJids, baileyAction);

                        const labels = {
                            add: '✅ *Added to group:*',
                            kick: '👢 *Removed from group:*',
                            promote: '⭐ *Promoted to Admin:*',
                            demote: '⬇️ *Demoted from Admin:*'
                        };
                        const taggedList = targetJids.map((j) => `@${j.split('@')[0]}`).join(', ');

                        await safeSendMessage(remoteJid, {
                            text: `${labels[actionWord]} ${taggedList}`,
                            mentions: targetJids
                        }, { quoted: msg });
                        console.log(`[Bot #${botNumber}] 👥 Group ${actionWord} executed on ${targetJids.join(', ')}`);
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Failed to ${actionWord} user (${err.message}).`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 2B-2. 🔥close & 🔥open (Lock or Unlock Group Chat)
                if (lowerCmd === `${PREFIX}close` || lowerCmd === `${PREFIX}open`) {
                    if (!isGroup) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 *${PREFIX}close* and *${PREFIX}open* can only be used inside a WhatsApp group.`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const groupMetadata = await sock.groupMetadata(remoteJid);
                        const botParticipant = groupMetadata.participants.find(
                            (p) => normalizeNumber(p.id) === myNumber
                        );
                        const isBotAdmin = Boolean(botParticipant?.admin);

                        if (!isBotAdmin) {
                            await safeSendMessage(remoteJid, {
                                text: `⚠️ You must be a *Group Admin* to lock or unlock this group.`
                            }, { quoted: msg });
                            continue;
                        }

                        const isClosing = lowerCmd === `${PREFIX}close`;
                        await sock.groupSettingUpdate(remoteJid, isClosing ? 'announcement' : 'not_announcement');

                        await safeSendMessage(remoteJid, {
                            text: isClosing
                                ? `🔒 *Group Closed* — Only admins can send messages now.`
                                : `🔓 *Group Opened* — All members can send messages now.`
                        }, { quoted: msg });
                        console.log(`[Bot #${botNumber}] 🔒 Group ${isClosing ? 'closed' : 'opened'} in ${groupMetadata.subject}`);
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Failed to update group settings (${err.message}).`
                        }, { quoted: msg });
                    }
                    continue;
                }




// ==================== PART 13A OF 15 ====================
                // 2C. 🔥wake (Ping Render server URL to prevent sleep)
                if (lowerCmd === `${PREFIX}wake`) {
                    const targetUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
                    if (!targetUrl) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ *RENDER_EXTERNAL_URL* is not set in your Render environment variables. Add it so the bot can ping itself every 10 mins!`
                        }, { quoted: msg });
                        continue;
                    }
                    try {
                        const res = await fetch(targetUrl);
                        await safeSendMessage(remoteJid, {
                            text: `🚀 *Render Server Awake!*\n🌐 *URL:* ${targetUrl}\n📡 *Status:* ${res.status} OK`
                        }, { quoted: msg });
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ *Ping Failed:* ${err.message}`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 2D. 🔥clear (Immediately wipe RAM message cache & isolated bot temp_media files)
                if (lowerCmd === `${PREFIX}clear`) {
                    const msgCount = messageStore.size;
                    messageStore.clear();

                    let fileCount = 0;
                    if (fs.existsSync(botTempDir)) {
                        for (const file of fs.readdirSync(botTempDir)) {
                            fs.unlinkSync(path.join(botTempDir, file));
                            fileCount++;
                        }
                    }

                    await safeSendMessage(remoteJid, {
                        text: `🧹 *Cache Cleared (Bot #${botNumber})!*\n• Freed *${msgCount}* stored messages\n• Deleted *${fileCount}* temporary media files`
                    }, { quoted: msg });
                    continue;
                }

                // 2E. 🔥save (Reply to any status photo or video to download it to your chat)
                if (lowerCmd === `${PREFIX}save`) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const quotedMsg = contextInfo?.quotedMessage;

                    if (!quotedMsg) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Reply directly to a WhatsApp status photo or video with *${PREFIX}save*.`
                        }, { quoted: msg });
                        continue;
                    }

                    const inner = unwrapMessage(quotedMsg);
                    const mediaType = inner?.imageMessage ? 'image' : inner?.videoMessage ? 'video' : null;

                    if (!mediaType) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 That replied status does not contain a downloadable photo or video.`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const buffer = await downloadMediaMessage(
                            { key: { remoteJid: 'status@broadcast', id: contextInfo.stanzaId }, message: inner },
                            'buffer',
                            {}
                        );
                        const myJid = `${myNumber}@s.whatsapp.net`;
                        const caption = inner[`${mediaType}Message`]?.caption || '📥 *Saved Status*';

                        await safeSendMessage(myJid, {
                            [mediaType]: buffer,
                            caption
                        });
                        console.log(`[Bot #${botNumber}] 📥 Saved status ${mediaType} to self`);
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Could not download status media (${err.message}).`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 2F. 🔥ghost on / off (Hide online presence, typing/rec & block read receipts/blue ticks)
                if (lowerCmd === `${PREFIX}ghost on` || lowerCmd === `${PREFIX}ghost off`) {
                    settings.ghostModeEnabled = lowerCmd === `${PREFIX}ghost on`;
                    if (settings.ghostModeEnabled) {
                        await rawSendPresenceUpdate('unavailable').catch(() => {});
                    }
                    await safeSendMessage(remoteJid, {
                        text: settings.ghostModeEnabled
                            ? `👻 *Ghost Mode is now ON (Bot #${botNumber})* — Online status, typing/recording & blue ticks blocked.`
                            : `👁️ *Ghost Mode is now OFF (Bot #${botNumber})* — Normal presence & read receipts restored.`
                    }, { quoted: msg });
                    continue;
                }


            // ==================== PART 13B OF 15 ====================
                // 2G. 🔥rec on / off (Toggle 10-second "recording audio..." presence on incoming DMs)
                if (lowerCmd === `${PREFIX}rec on` || lowerCmd === `${PREFIX}rec off`) {
                    settings.recordingIndicatorEnabled = lowerCmd === `${PREFIX}rec on`;
                    if (settings.recordingIndicatorEnabled) settings.typingIndicatorEnabled = false;
                    await safeSendMessage(remoteJid, {
                        text: settings.recordingIndicatorEnabled
                            ? `🎙️ *10s Recording Indicator is now ON (Bot #${botNumber})* for incoming DMs.`
                            : `⏸️ *10s Recording Indicator is now OFF (Bot #${botNumber})*.`
                    }, { quoted: msg });
                    continue;
                }

                // 2H. 🔥typing on / off (Toggle 10-second "typing..." presence on incoming DMs)
                if (lowerCmd === `${PREFIX}typing on` || lowerCmd === `${PREFIX}typing off`) {
                    settings.typingIndicatorEnabled = lowerCmd === `${PREFIX}typing on`;
                    if (settings.typingIndicatorEnabled) settings.recordingIndicatorEnabled = false;
                    await safeSendMessage(remoteJid, {
                        text: settings.typingIndicatorEnabled
                            ? `⌨️ *10s Typing Indicator is now ON (Bot #${botNumber})* for incoming DMs.`
                            : `⏸️ *10s Typing Indicator is now OFF (Bot #${botNumber})*.`
                    }, { quoted: msg });
                    continue;
                }

                // 2I. 🔥pp / 🔥getpp (Download HD Profile Picture)
                if (lowerCmd === `${PREFIX}pp` || lowerCmd === `${PREFIX}getpp` || lowerCmd.startsWith(`${PREFIX}pp `) || lowerCmd.startsWith(`${PREFIX}getpp `)) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const argText = rawCmd.replace(new RegExp(`^${PREFIX}(?:getpp|pp)`, 'i'), '').trim();

                    let targetJid = null;
                    if (argText) {
                        const digits = argText.replace(/\D/g, '');
                        if (digits.length >= 7) {
                            targetJid = `${digits}@s.whatsapp.net`;
                        }
                    } else if (contextInfo?.participant) {
                        targetJid = contextInfo.participant;
                    } else if (isDM) {
                        targetJid = remoteJid;
                    }

                    if (!targetJid) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Use *${PREFIX}pp* inside a DM, reply to someone's message, or type *${PREFIX}pp 2547XXXXXXXX*.`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
                        await safeSendMessage(remoteJid, {
                            image: { url: ppUrl },
                            caption: `🖼️ *Profile Picture* (@${targetJid.split('@')[0]})`,
                            mentions: [targetJid]
                        }, { quoted: msg });
                        console.log(`[Bot #${botNumber}] 🖼️ Downloaded profile picture for ${targetJid}`);
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Could not fetch profile picture (the user may have hidden their DP or has no profile photo).`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 2J. 🔥tagall & 🔥hidetag (Group Mention Commands — works even if not admin)
                if (lowerCmd === `${PREFIX}tagall` || lowerCmd.startsWith(`${PREFIX}tagall `) || lowerCmd === `${PREFIX}hidetag` || lowerCmd.startsWith(`${PREFIX}hidetag `)) {
                    if (!isGroup) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 *${PREFIX}tagall* and *${PREFIX}hidetag* can only be used inside a WhatsApp group.`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const groupMetadata = await sock.groupMetadata(remoteJid);
                        const participants = groupMetadata.participants.map((p) => p.id);
                        const isHidden = lowerCmd.startsWith(`${PREFIX}hidetag`);
                        const customMsg = rawCmd.replace(new RegExp(`^${PREFIX}(?:tagall|hidetag)`, 'i'), '').trim();

                        if (isHidden) {
                            await safeSendMessage(remoteJid, {
                                text: customMsg || '📢 *Attention everyone!*',
                                mentions: participants
                            });
                        } else {
                            const header = customMsg ? `📢 *${customMsg}*\n\n` : `📢 *Group Mention:*\n\n`;
                            const mentionList = participants.map((jid) => `• @${jid.split('@')[0]}`).join('\n');
                            await safeSendMessage(remoteJid, {
                                text: `${header}${mentionList}`,
                                mentions: participants
                            });
                        }
                        console.log(`[Bot #${botNumber}] 📢 Tagged ${participants.length} members in ${groupMetadata.subject}`);
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Could not fetch group members (${err.message}).`
                        }, { quoted: msg });
                    }
                    continue;
                }



                // ==================== PART 14 OF 15 ====================
                // 2K. 🔥hack (Harmless Animated Prank — sends each prank step as its own message)
                if (lowerCmd === `${PREFIX}hack` || lowerCmd.startsWith(`${PREFIX}hack `)) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const argText = rawCmd.slice(`${PREFIX}hack`.length).trim();

                    let targetJid = contextInfo?.participant || contextInfo?.mentionedJid?.[0] || (isDM ? remoteJid : null);
                    const targetLabel = targetJid ? `@${targetJid.split('@')[0]}` : (argText || 'Target');
                    const mentions = targetJid ? [targetJid] : [];

                    const stages = [
                        `💻 *Initializing prank terminal on ${targetLabel}...*\n[██░░░░░░░░] 20%`,
                        `📡 *Scanning Bluetooth toothbrushes & Wi-Fi routers...*\n[█████░░░░░] 50%`,
                        `📂 *Extracting 9,412 cringe selfies & secret memes...*\n[████████░░] 80%`,
                        `✅ *All chats are exported for ${targetLabel}!*\n😂 Relax—just a prank, nothing was touched!`
                    ];

                    try {
                        for (let i = 0; i < stages.length; i++) {
                            await safeSendMessage(
                                remoteJid,
                                { text: stages[i], mentions },
                                i === 0 ? { quoted: msg } : undefined
                            );
                            if (i < stages.length - 1) {
                                await sleep(1500);
                            }
                        }
                    } catch (err) {
                        console.error(`[Bot #${botNumber}] ⚠️ Hack prank error:`, err.message);
                    }
                    continue;
                }

                // 2L. 🔥status on / off
                if (lowerCmd === `${PREFIX}status on` || lowerCmd === `${PREFIX}status off`) {
                    settings.autoStatusEnabled = lowerCmd === `${PREFIX}status on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.autoStatusEnabled
                            ? `✅ *Auto-Status is now ON (Bot #${botNumber})* (viewing & reacting with ${settings.currentStatusEmoji}).`
                            : `⏸️ *Auto-Status is now OFF (Bot #${botNumber})* (statuses will keep green rings).`
                    }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🔄 Auto-Status set to ${settings.autoStatusEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2M. 🔥react on / off
                if (lowerCmd === `${PREFIX}react on` || lowerCmd === `${PREFIX}react off`) {
                    settings.autoReactEnabled = lowerCmd === `${PREFIX}react on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.autoReactEnabled
                            ? `✅ *DM Auto-React is now ON (Bot #${botNumber})* (reacting with ${settings.currentReactionEmoji}).`
                            : `⏸️ *DM Auto-React is now OFF (Bot #${botNumber})*.`
                    }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🔄 DM Auto-React set to ${settings.autoReactEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2N. 🔥antidelete on / off
                if (lowerCmd === `${PREFIX}antidelete on` || lowerCmd === `${PREFIX}antidelete off`) {
                    settings.autoDeleteEnabled = lowerCmd === `${PREFIX}antidelete on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.autoDeleteEnabled
                            ? `✅ *Auto-AntiDelete is now ON (Bot #${botNumber})* (recovering deleted messages & media).`
                            : `⏸️ *Auto-AntiDelete is now OFF (Bot #${botNumber})*.`
                    }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🔄 Auto-AntiDelete set to ${settings.autoDeleteEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2O. 🔥statusemoji <emoji>
                if (lowerCmd.startsWith(`${PREFIX}statusemoji`)) {
                    const statusEmojiCandidate = rawCmd.slice(`${PREFIX}statusemoji`.length).trim();
                    if (statusEmojiCandidate && emojiRegex.test(statusEmojiCandidate)) {
                        settings.currentStatusEmoji = statusEmojiCandidate;
                        await safeSendMessage(remoteJid, {
                            text: `✅ Status reaction emoji updated to ${settings.currentStatusEmoji} *(Bot #${botNumber})*`
                        }, { quoted: msg });
                        console.log(`[Bot #${botNumber}] 🎨 Status emoji changed to ${settings.currentStatusEmoji}`);
                    } else {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Send a valid emoji like: *${PREFIX}statusemoji ❤️*`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 2P. 🔥antiedit
                if (lowerCmd === `${PREFIX}antiedit`) {
                    const quotedId = getQuotedMessageId(msg.message);

                    if (!quotedId) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Reply directly to an edited message with *${PREFIX}antiedit* to see the original text.`
                        }, { quoted: msg });
                        continue;
                    }

                    const saved = messageStore.get(quotedId);
                    if (!saved) {
                        await safeSendMessage(remoteJid, {
                            text: `🔥 Original message not found (sent before bot came online or cleared after 30 mins).`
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
                        await safeSendMessage(remoteJid, {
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

                    await safeSendMessage(remoteJid, {
                        text: replyLines.join('\n')
                    }, { quoted: msg });
                    continue;
                }

                // 2Q. 🔥emoji <emoji> OR 🔥<emoji> (change DM reaction emoji dynamically)
                const afterPrefix = rawCmd.slice(PREFIX.length).trim();
                const emojiCandidate = afterPrefix.toLowerCase().startsWith('emoji')
                    ? afterPrefix.slice(5).trim()
                    : afterPrefix;

                if (emojiCandidate && emojiRegex.test(emojiCandidate)) {
                    settings.currentReactionEmoji = emojiCandidate;
                    await safeSendMessage(remoteJid, {
                        text: `✅ DM auto-reaction emoji updated to ${settings.currentReactionEmoji} *(Bot #${botNumber})*`
                    }, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 🎨 Reaction emoji changed to ${settings.currentReactionEmoji}`);
                    continue;
                }
            }



           // ==================== PART 15 OF 15 ====================
            // Ignore your own normal messages and reactions
            if (isOwnMessage) continue;
            if (msg.message.reactionMessage || protocolMsg) continue;
            if (!settings.botActive) continue;

            // 3. Save incoming text & media (<20MB) into isolated botTempDir for 🔥antiedit & auto-antidelete
            if (msg.key.id) {
                const cachedMedia = await cacheIncomingMedia(msg.message, msg.key.id, botTempDir);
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

            // Only run presence indicators & auto-reactions on Direct Messages (DMs)
            if (!isDM) continue;

            // 4. Skip offline backlog before presence/reacting
            const msgTimestamp = Number(msg.messageTimestamp) * 1000;
            if (!msgTimestamp || msgTimestamp < onlineSince) continue;

            // 4B. Show "recording audio..." or "typing..." for 10s (strictly paused while Ghost Mode is ON)
            if (!settings.ghostModeEnabled && (settings.recordingIndicatorEnabled || settings.typingIndicatorEnabled)) {
                const presenceType = settings.recordingIndicatorEnabled ? 'recording' : 'composing';
                (async () => {
                    try {
                        await sock.sendPresenceUpdate(presenceType, remoteJid);
                        await sleep(10000); // 10 seconds
                        await sock.sendPresenceUpdate('paused', remoteJid);
                    } catch {}
                })();
            }

            // 5. Auto-react to every incoming DM if enabled
            if (!settings.autoReactEnabled) continue;

            reactionQueue = reactionQueue.then(async () => {
                const delay = getRandomDelay();
                await sleep(delay);

                try {
                    await sock.sendMessage(remoteJid, {
                        react: {
                            text: settings.currentReactionEmoji,
                            key: msg.key
                        }
                    });
                    if (settings.ghostModeEnabled) {
                        await rawSendPresenceUpdate('unavailable').catch(() => {});
                    }
                    console.log(`[Bot #${botNumber}] Reacted with ${settings.currentReactionEmoji} to ${remoteJid} after ${(delay / 1000).toFixed(1)}s`);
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

    const seenSessions = new Set();
    for (const [key, sessionId] of botEntries) {
        const botNumber = key.split('_')[2];
        const trimmedSession = sessionId.trim();

        if (seenSessions.has(trimmedSession)) {
            console.error(`[Bot #${botNumber}] ❌ Skipping duplicate session string identical to another SESSION_ID!`);
            continue;
        }
        seenSessions.add(trimmedSession);

        await startBotInstance(botNumber, trimmedSession);
        await sleep(3000);
    }
}

const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Multi-Bot Auto-Reactor, Anti-Edit & Group Manager is running!');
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
 
                
