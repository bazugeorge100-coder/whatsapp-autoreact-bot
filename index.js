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
const FRUSTRATE_REPLY = '👽👽👽👽👽👽👽👽👽👽';
const PREFIX = '🔥';

// Timing & 30-minute cleanup settings
const MIN_DELAY_MS = 1200;                  // 1.2s min reaction delay
const MAX_DELAY_MS = 2800;                  // 2.8s max reaction delay
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Free RAM & temp files every 30 minutes

const allMessageStores = [];
const activeAccountJids = new Map(); // Tracks connected phone number per bot instance

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomDelay = () => Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;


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

        for (const store of allMessageStores) {
            for (const [msgId, data] of store.entries()) {
                if (now - data.timestamp > CLEANUP_INTERVAL_MS) {
                    store.delete(msgId);
                    clearedMessages++;
                }
            }
        }

        if (fs.existsSync(BASE_SESSION_DIR)) {
            for (const folder of fs.readdirSync(BASE_SESSION_DIR)) {
                const folderPath = path.join(BASE_SESSION_DIR, folder);
                if (!fs.statSync(folderPath).isDirectory()) continue;
                for (const file of fs.readdirSync(folderPath)) {
                    if (file === 'creds.json') continue;
                    const filePath = path.join(folderPath, file);
                    if (now - fs.statSync(filePath).mtimeMs > CLEANUP_INTERVAL_MS) {
                        fs.unlinkSync(filePath);
                        deletedDiskFiles++;
                    }
                }
            }
        }

        if (fs.existsSync(BASE_TEMP_MEDIA_DIR)) {
            for (const entry of fs.readdirSync(BASE_TEMP_MEDIA_DIR)) {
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

 
       // ==================== PART 6 OF 15 ====================
async function startBotInstance(botNumber, sessionId) {
    const sessionDir = restoreSession(botNumber, sessionId);
    if (!sessionDir) return;

    const botTempDir = path.join(BASE_TEMP_MEDIA_DIR, `bot_${botNumber}`);
    let onlineSince = Date.now();
    let reactionQueue = Promise.resolve();
    let keepAliveTimer = null;
    let myNumber = '';
    let myLidNumber = '';

    // Strictly isolated per-session runtime settings
    const settings = {
        botActive: true,                  // Master power switch (ON initially)
        groupActive: false,               // Silent in groups until owner sends 🔥group on
        frustrateEnabled: false,          // OFF initially (replies 10x 👽 to every DM)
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

    async function safeSendMessage(jid, content, options) {
        const sent = await sock.sendMessage(jid, content, options);
        if (sent?.key?.id) {
            sentBotMessageIds.add(sent.key.id);
            if (sentBotMessageIds.size > 500) {
                const oldest = sentBotMessageIds.values().next().value;
                sentBotMessageIds.delete(oldest);
            }
        }
        return sent;
    }

    function isSelfGroupAdmin(groupMetadata) {
        return groupMetadata.participants.some((p) => {
            const pNum = normalizeNumber(p.id);
            const matchesMe = (myNumber && pNum === myNumber) || (myLidNumber && pNum === myLidNumber);
            return matchesMe && Boolean(p.admin);
        });
    }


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
            myLidNumber = normalizeNumber(sock.user?.lid);

            for (const [otherBot, otherNum] of activeAccountJids.entries()) {
                if (otherBot !== botNumber && otherNum && otherNum === myNumber) {
                    console.error(`[Bot #${botNumber}] ⚠️ WARNING: Account ${myNumber} is already running on Bot #${otherBot}! Check your SESSION_ID_${botNumber} in .env.`);
                }
            }
            activeAccountJids.set(botNumber, myNumber);

            console.log(`[Bot #${botNumber}] ✅ Online (${myNumber})! Owner: ${BOT_OWNER_NAME} | Groups: SILENT | Auto-React: OFF`);

            if (keepAliveTimer) clearInterval(keepAliveTimer);
            keepAliveTimer = setInterval(() => {
                sock.sendPresenceUpdate('unavailable').catch(() => {});
            }, 15 * 60 * 1000);
        }
    });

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
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const remoteJid = msg.key.remoteJid;
            if (!remoteJid) continue;
            if (msg.key.id && sentBotMessageIds.has(msg.key.id)) continue;

            const rawSenderJid = msg.key.fromMe
                ? (sock.user?.id || '')
                : (msg.key.participant || msg.key.participantAlt || msg.participant || remoteJid);
            const senderNumber = normalizeNumber(rawSenderJid);
            const isOwnMessage = Boolean(
                msg.key.fromMe &&
                ((!myNumber && !myLidNumber) || senderNumber === myNumber || senderNumber === myLidNumber)
            );

            if (!settings.botActive && !isOwnMessage) continue;


      // ==================== PART 8 OF 15 ====================
            // 0. Fixed Auto-View & Auto-Like WhatsApp Status (OFF initially)
            if (remoteJid === 'status@broadcast') {
                if (!settings.botActive || !settings.autoStatusEnabled || isOwnMessage) continue;

                const statusId = msg.key.id;
                if (statusId && viewedStatuses.has(statusId)) continue;

                // Allow statuses posted shortly before reconnect (5 min grace) so none are skipped
                const msgTimestamp = Number(msg.messageTimestamp) * 1000;
                if (msgTimestamp && msgTimestamp < onlineSince - 5 * 60 * 1000) continue;

                const statusParticipant =
                    msg.key.participantAlt ||
                    msg.key.participant ||
                    msg.participant;

                if (statusParticipant) {
                    if (statusId) {
                        viewedStatuses.add(statusId);
                        if (viewedStatuses.size > 500) {
                            const firstKey = viewedStatuses.values().next().value;
                            viewedStatuses.delete(firstKey);
                        }
                    }

                    const statusRecipients = Array.from(
                        new Set([
                            statusParticipant,
                            msg.key.participant,
                            msg.key.participantAlt,
                            sock.user?.id
                        ].filter(Boolean))
                    );

                    reactionQueue = reactionQueue.then(async () => {
                        const delay = getRandomDelay();
                        await sleep(delay);

                        try {
                            await sock.readMessages([msg.key]);
                            await sock.sendMessage(
                                'status@broadcast',
                                {
                                    react: {
                                        text: settings.currentStatusEmoji,
                                        key: msg.key
                                    }
                                },
                                {
                                    statusJidList: statusRecipients
                                }
                            );
                            console.log(`[Bot #${botNumber}] 👀 Viewed & ${settings.currentStatusEmoji} Liked status from ${statusParticipant}`);
                        } catch (err) {
                            console.error(`[Bot #${botNumber}] ⚠️ Status view/like error:`, err.message);
                        }
                    });
                }
                continue;
            }

            if (type !== 'notify') continue;

            const isDM = remoteJid.endsWith('@s.whatsapp.net') || remoteJid.endsWith('@lid');
            const isGroup = remoteJid.endsWith('@g.us');

            // Group Silence Gate: stay completely silent in groups unless owner is activating 🔥group on
            if (isGroup && !settings.groupActive && !isOwnMessage) continue;

      
// ==================== PART 9 OF 15 ====================
            // 1A. Intercept incoming edit packets silently (all Baileys v7 formats)
            const editedWrapper = msg.message.editedMessage?.message?.protocolMessage;
            const protocolMsg = msg.message.protocolMessage || editedWrapper;
            const isEditPacket =
                protocolMsg &&
                (protocolMsg.type === 14 || protocolMsg.type === 'MESSAGE_EDIT') &&
                protocolMsg.key?.id;

            if (isEditPacket) {
                if (settings.botActive && (!isGroup || settings.groupActive)) {
                    recordEdit(protocolMsg.key.id, protocolMsg.editedMessage);
                }
                continue;
            }

            // 1B. Auto-recover deleted text & media with clean modern formatting
            const isDeletePacket =
                protocolMsg &&
                (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE') &&
                protocolMsg.key?.id;

            if (isDeletePacket) {
                if (!settings.botActive || !settings.autoDeleteEnabled) continue;
                if (isGroup && !settings.groupActive) continue;

                const deletedId = protocolMsg.key.id;
                const saved = messageStore.get(deletedId);

                if (saved) {
                    const displayName = msg.pushName?.trim() || saved.senderName;
                    const senderLabel = displayName || 'Unknown';

                    const finalDeletedText = saved.versions[saved.versions.length - 1];
                    const wasEdited = saved.edited || saved.versions.length > 1;
                    const editNote = wasEdited && saved.versions[0] ? `\n_Original:_ ${saved.versions[0]}` : '';
                    const deletedByLine = `\n_Deleted by:_ *${senderLabel}*`;

                    try {
                        if (saved.media && fs.existsSync(saved.media.filePath)) {
                            const buffer = fs.readFileSync(saved.media.filePath);
                            const captionText = finalDeletedText
                                ? `🗑️ *Deleted Media*\n${finalDeletedText}${editNote}${deletedByLine}`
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

                            if (saved.media.mediaType === 'audio' || saved.media.mediaType === 'sticker') {
                                const mediaLabel = saved.media.mediaType === 'audio' ? 'Voice Note / Audio' : 'Sticker';
                                await safeSendMessage(remoteJid, {
                                    text: `🗑️ *Deleted ${mediaLabel}* — _by ${senderLabel}_`
                                });
                            }
                        } else if (finalDeletedText) {
                            await safeSendMessage(remoteJid, {
                                text: `🗑️ *Deleted Message*\n${finalDeletedText}${editNote}${deletedByLine}`
                            });
                        }
                        console.log(`[Bot #${botNumber}] 🗑️ Recovered deleted item in ${remoteJid} (by ${senderLabel})`);
                    } catch (err) {
                        console.error(`[Bot #${botNumber}] Failed to recover deleted item:`, err.message);
                    }
                }
                continue;
            }


    // ==================== PART 10 OF 15 ====================
            const text = extractText(msg.message);

            const isOtherActiveBot =
                !isOwnMessage &&
                senderNumber &&
                Array.from(activeAccountJids.values()).includes(senderNumber);

            // Public Command: 🔥menu (respects groupActive when inside a group)
            if (text && (settings.botActive || isOwnMessage) && !isOtherActiveBot) {
                const normalizedMenuCheck = text.trim().replace(/\s+/g, '').toLowerCase();
                if (normalizedMenuCheck === `${PREFIX}menu`) {
                    if (isGroup && !settings.groupActive && !isOwnMessage) continue;

                    const menuText = [
                        `╭──〔 🤖 *COMMAND MENU* 〕──`,
                        `│ 👑 *Owner:* ${BOT_OWNER_NAME}`,
                        `│ 🔑 *Prefix:* ${PREFIX}`,
                        `╰────────────────────`,
                        ``,
                        `🌐 *PUBLIC*`,
                        `• *${PREFIX}menu* — Display command list`,
                        ``,
                        `📊 *BOT STATUS*`,
                        `• *${PREFIX}status* — Live system overview`,
                        `• *${PREFIX}uptime* — Bot running duration`,
                        `• *${PREFIX}speed* / *${PREFIX}ping* — Response latency`,
                        `• *${PREFIX}owner* — Bot creator info`,
                        `• *${PREFIX}wake* — Keep server awake`,
                        `• *${PREFIX}clear* — Wipe RAM & temp cache`,
                        ``,
                        `👥 *GROUP CONTROLS*`,
                        `• *${PREFIX}group on / off* — Enable or mute bot in groups`,
                        `• *${PREFIX}add <number>* — Add member (auto-invites if blocked)`,
                        `• *${PREFIX}kick* — Remove member`,
                        `• *${PREFIX}promote* — Grant admin role`,
                        `• *${PREFIX}demote* — Revoke admin role`,
                        `• *${PREFIX}close* / *${PREFIX}open* — Lock or unlock group chat`,
                        `• *${PREFIX}tagall* / *${PREFIX}hidetag* — Mention all members`,
                        ``,
                        `⚡ *AUTOMATION & PRIVACY*`,
                        `• *${PREFIX}bot on / off* — Master power switch`,
                        `• *${PREFIX}frustrate on / off* — Reply 10x 👽 to every DM`,
                        `• *${PREFIX}rec on / off* — 10s recording indicator`,
                        `• *${PREFIX}typing on / off* — 10s typing indicator`,
                        `• *${PREFIX}status on / off* — Auto-view & like statuses`,
                        `• *${PREFIX}statusemoji ❤️* — Set status emoji`,
                        `• *${PREFIX}react on / off* — DM auto-reactions`,
                        `• *${PREFIX}emoji 💀* — Set DM reaction emoji`,
                        `• *${PREFIX}antidelete on / off* — Recover deleted messages`,
                        `• *${PREFIX}antiedit* — Reveal original edited text`,
                        `• *${PREFIX}save* — Save replied status media`,
                        `• *${PREFIX}pp* — Download profile photo`,
                        `• *${PREFIX}hack* — Terminal prank animation`,
                        ``,
                        `📡 *LIVE STATE*`,
                        `• *Power:* ${settings.botActive ? '🟢 ON' : '🔴 OFF'}  |  *Groups:* ${settings.groupActive ? '🟢 ON' : '🔴 OFF'}`,
                        `• *Frustrate:* ${settings.frustrateEnabled ? '🟢 ON' : '⚪ OFF'}  |  *Auto-React:* ${settings.autoReactEnabled ? `🟢 ON (${settings.currentReactionEmoji})` : '⚪ OFF'}`,
                        `• *Auto-Status:* ${settings.autoStatusEnabled ? `🟢 ON (${settings.currentStatusEmoji})` : '⚪ OFF'}  |  *Anti-Delete:* ${settings.autoDeleteEnabled ? '🟢 ON' : '⚪ OFF'}`
                    ].join('\n');

                    await safeSendMessage(remoteJid, { text: menuText }, { quoted: msg });
                    continue;
                }
            }

            // 2. Owner-only Commands
            if (isOwnMessage && text && text.trim().startsWith(PREFIX)) {
                const rawCmd = text.trim();
                const lowerCmd = rawCmd.toLowerCase();
                const emojiRegex = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*)$/u;

                // Master Switch: 🔥bot off / 🔥bot on
                if (lowerCmd === `${PREFIX}bot off` || lowerCmd === `${PREFIX}bot on`) {
                    settings.botActive = lowerCmd === `${PREFIX}bot on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.botActive
                            ? `🟢 *System Online* — All active features resumed.`
                            : `🔇 *System Silenced* — Bot paused until *${PREFIX}bot on*.`
                    }, { quoted: msg });
                    continue;
                }

                // Group Activation Switch: 🔥group on / 🔥group off
                if (lowerCmd === `${PREFIX}group on` || lowerCmd === `${PREFIX}group off`) {
                    settings.groupActive = lowerCmd === `${PREFIX}group on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.groupActive
                            ? `👥 *Group Mode Enabled* — Bot is now active in groups.`
                            : `🤫 *Group Mode Muted* — Bot is now silent in all groups.`
                    }, { quoted: msg });
                    continue;
                }


           // ==================== PART 11 OF 15 ====================
                // 🔥status (Full Modern Bot Status Card)
                if (lowerCmd === `${PREFIX}status` || lowerCmd === `${PREFIX}botstatus` || lowerCmd === `${PREFIX}alive`) {
                    const start = Date.now();
                    const sentMsg = await safeSendMessage(remoteJid, { text: '📊 _Fetching system status..._' }, { quoted: msg });
                    const latency = Date.now() - start;
                    const uptimeStr = formatUptime(Date.now() - botStartTime);

                    const statusCard = [
                        `╭──〔 🤖 *SYSTEM STATUS* 〕──`,
                        `│ 👑 *Owner:* ${BOT_OWNER_NAME}`,
                        `│ 🔑 *Prefix:* ${PREFIX}`,
                        `│ ⚡ *Speed:* ${latency}ms`,
                        `│ ⏱️ *Uptime:* ${uptimeStr}`,
                        `│ 📱 *Account:* +${myNumber || 'Connected'}`,
                        `╰────────────────────`,
                        ``,
                        `⚙️ *MODULES*`,
                        `• *Bot Power:* ${settings.botActive ? '🟢 Active' : '🔴 Silent'}`,
                        `• *Group Mode:* ${settings.groupActive ? '🟢 Active' : '🔴 Silent'}`,
                        `• *Frustrate DM:* ${settings.frustrateEnabled ? '🟢 ON (10x 👽)' : '⚪ OFF'}`,
                        `• *DM Auto-React:* ${settings.autoReactEnabled ? `🟢 ON (${settings.currentReactionEmoji})` : '⚪ OFF'}`,
                        `• *Auto-Status:* ${settings.autoStatusEnabled ? `🟢 ON (${settings.currentStatusEmoji})` : '⚪ OFF'}`,
                        `• *Auto-AntiDelete:* ${settings.autoDeleteEnabled ? '🟢 ON' : '⚪ OFF'}`,
                        `• *10s Recording:* ${settings.recordingIndicatorEnabled ? '🟢 ON' : '⚪ OFF'}`,
                        `• *10s Typing:* ${settings.typingIndicatorEnabled ? '🟢 ON' : '⚪ OFF'}`
                    ].join('\n');

                    await safeSendMessage(remoteJid, { text: statusCard, edit: sentMsg.key });
                    continue;
                }

                // 🔥uptime (Running Duration)
                if (lowerCmd === `${PREFIX}uptime`) {
                    const uptimeStr = formatUptime(Date.now() - botStartTime);
                    await safeSendMessage(remoteJid, {
                        text: `⏱️ *Uptime:* ${uptimeStr}`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥speed & 🔥ping (Latency Check)
                if (lowerCmd === `${PREFIX}speed` || lowerCmd === `${PREFIX}ping`) {
                    const start = Date.now();
                    const sentMsg = await safeSendMessage(remoteJid, { text: '⚡ _Testing latency..._' }, { quoted: msg });
                    const latency = Date.now() - start;
                    const uptimeStr = formatUptime(Date.now() - botStartTime);

                    await safeSendMessage(remoteJid, {
                        text: `⚡ *Speed:* ${latency}ms\n⏱️ *Uptime:* ${uptimeStr}`,
                        edit: sentMsg.key
                    });
                    continue;
                }

                // 🔥owner (Creator Info)
                if (lowerCmd === `${PREFIX}owner`) {
                    await safeSendMessage(remoteJid, {
                        text: `👑 *Owner:* ${BOT_OWNER_NAME}\n📱 *Account:* +${myNumber || 'Connected'}`
                    }, { quoted: msg });
                    continue;
                }


// ==================== PART 12 OF 15 ====================
                // 🔥add, 🔥kick, 🔥promote, 🔥demote (Fixed LID Admin Check + Auto-Invite on 403)
                if (
                    lowerCmd === `${PREFIX}add` || lowerCmd.startsWith(`${PREFIX}add `) ||
                    lowerCmd === `${PREFIX}kick` || lowerCmd.startsWith(`${PREFIX}kick `) ||
                    lowerCmd === `${PREFIX}promote` || lowerCmd.startsWith(`${PREFIX}promote `) ||
                    lowerCmd === `${PREFIX}demote` || lowerCmd.startsWith(`${PREFIX}demote `)
                ) {
                    if (!isGroup) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Group commands only work inside a WhatsApp group.`
                        }, { quoted: msg });
                        continue;
                    }

                    const actionMatch = lowerCmd.match(new RegExp(`^${PREFIX}(add|kick|promote|demote)`));
                    const actionWord = actionMatch ? actionMatch[1] : '';
                    const argText = rawCmd.slice(`${PREFIX}${actionWord}`.length).trim();
                    const targetJids = resolveTargetJids(msg, argText);

                    if (targetJids.length === 0) {
                        await safeSendMessage(remoteJid, {
                            text: `💡 Reply to a message, *@mention* a user, or type a number (e.g. *${PREFIX}${actionWord} 2547XXXXXXXX*).`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const groupMetadata = await sock.groupMetadata(remoteJid);
                        if (!isSelfGroupAdmin(groupMetadata)) {
                            await safeSendMessage(remoteJid, {
                                text: `⚠️ You must be a *Group Admin* to run *${PREFIX}${actionWord}*.`
                            }, { quoted: msg });
                            continue;
                        }

                        const baileyAction = actionWord === 'kick' ? 'remove' : actionWord;

                        if (actionWord === 'add') {
                            const results = await sock.groupParticipantsUpdate(remoteJid, targetJids, 'add');
                            const added = [];
                            const invited = [];

                            for (const res of results) {
                                const status = String(res.status || '');
                                if (status === '200') {
                                    added.push(res.jid);
                                } else if (status === '403' || status === '408') {
                                    try {
                                        const code = await sock.groupInviteCode(remoteJid);
                                        const inviteUrl = `https://whatsapp.com{code}`;
                                        await safeSendMessage(res.jid, {
                                            text: `📩 *Group Invitation*\nYou were invited to join *${groupMetadata.subject}*:\n${inviteUrl}`
                                        });
                                        invited.push(res.jid);
                                    } catch (invErr) {
                                        console.error(`[Bot #${botNumber}] Failed to DM invite to ${res.jid}:`, invErr.message);
                                    }
                                }
                            }

                            const lines = [];
                            const mentions = [...added, ...invited];
                            if (added.length) {
                                lines.push(`✅ *Added:* ${added.map((j) => `@${j.split('@')[0]}`).join(', ')}`);
                            }
                            if (invited.length) {
                                lines.push(`📩 *Privacy Restricted — Sent Group Invite Link via DM:* ${invited.map((j) => `@${j.split('@')[0]}`).join(', ')}`);
                            }
                            if (lines.length === 0) {
                                lines.push(`⚠️ Could not add user(s) — check if the number is registered on WhatsApp.`);
                            }

                            await safeSendMessage(remoteJid, { text: lines.join('\n'), mentions }, { quoted: msg });
                        } else {
                            await sock.groupParticipantsUpdate(remoteJid, targetJids, baileyAction);
                            const labels = {
                                kick: '👢 *Removed:*',
                                promote: '⭐ *Promoted to Admin:*',
                                demote: '⬇️ *Demoted from Admin:*'
                            };
                            const taggedList = targetJids.map((j) => `@${j.split('@')[0]}`).join(', ');
                            await safeSendMessage(remoteJid, {
                                text: `${labels[actionWord]} ${taggedList}`,
                                mentions: targetJids
                            }, { quoted: msg });
                        }
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Action failed: ${err.message}`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 🔥close & 🔥open (Lock or Unlock Group Chat)
                if (lowerCmd === `${PREFIX}close` || lowerCmd === `${PREFIX}open`) {
                    if (!isGroup) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Group commands only work inside a WhatsApp group.`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const groupMetadata = await sock.groupMetadata(remoteJid);
                        if (!isSelfGroupAdmin(groupMetadata)) {
                            await safeSendMessage(remoteJid, {
                                text: `⚠️ You must be a *Group Admin* to lock or unlock this group.`
                            }, { quoted: msg });
                            continue;
                        }

                        const isClosing = lowerCmd === `${PREFIX}close`;
                        await sock.groupSettingUpdate(remoteJid, isClosing ? 'announcement' : 'not_announcement');
                        await safeSendMessage(remoteJid, {
                            text: isClosing
                                ? `🔒 *Group Locked* — Only admins can send messages.`
                                : `🔓 *Group Unlocked* — Everyone can send messages.`
                        }, { quoted: msg });
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Failed to update group: ${err.message}`
                        }, { quoted: msg });
                    }
                    continue;
                }


             // ==================== PART 13 OF 15 ====================
                // 🔥wake (Ping Render server URL to prevent sleep)
                if (lowerCmd === `${PREFIX}wake`) {
                    const targetUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
                    if (!targetUrl) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ *RENDER_EXTERNAL_URL* is not configured in Render environment variables.`
                        }, { quoted: msg });
                        continue;
                    }
                    try {
                        const res = await fetch(targetUrl);
                        await safeSendMessage(remoteJid, {
                            text: `🚀 *Server Awake*\n• *URL:* ${targetUrl}\n• *Status:* ${res.status} OK`
                        }, { quoted: msg });
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ *Ping Failed:* ${err.message}`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 🔥clear (Wipe RAM message cache & temporary media files)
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
                        text: `🧹 *Cache Cleared*\n• *Messages Freed:* ${msgCount}\n• *Temp Files Deleted:* ${fileCount}`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥save (Reply to any status photo or video to save it to your DM)
                if (lowerCmd === `${PREFIX}save`) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const quotedMsg = contextInfo?.quotedMessage;

                    if (!quotedMsg) {
                        await safeSendMessage(remoteJid, {
                            text: `💡 Reply directly to a status photo or video with *${PREFIX}save*.`
                        }, { quoted: msg });
                        continue;
                    }

                    const inner = unwrapMessage(quotedMsg);
                    const mediaType = inner?.imageMessage ? 'image' : inner?.videoMessage ? 'video' : null;

                    if (!mediaType) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ That replied status has no downloadable photo or video.`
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
                        await safeSendMessage(myJid, { [mediaType]: buffer, caption });
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Could not download status media: ${err.message}`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 🔥frustrate on / off (Reply with 10x 👽 to every incoming DM)
                if (lowerCmd === `${PREFIX}frustrate on` || lowerCmd === `${PREFIX}frustrate off`) {
                    settings.frustrateEnabled = lowerCmd === `${PREFIX}frustrate on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.frustrateEnabled
                            ? `👽 *Frustrate Mode ON* — Every incoming DM will be replied with ${FRUSTRATE_REPLY}.`
                            : `⚪ *Frustrate Mode OFF* — Normal DM behavior restored.`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥rec on / off (10-second "recording audio..." presence on DMs)
                if (lowerCmd === `${PREFIX}rec on` || lowerCmd === `${PREFIX}rec off`) {
                    settings.recordingIndicatorEnabled = lowerCmd === `${PREFIX}rec on`;
                    if (settings.recordingIndicatorEnabled) settings.typingIndicatorEnabled = false;
                    await safeSendMessage(remoteJid, {
                        text: settings.recordingIndicatorEnabled
                            ? `🎙️ *10s Recording Indicator ON*`
                            : `⚪ *10s Recording Indicator OFF*`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥typing on / off (10-second "typing..." presence on DMs)
                if (lowerCmd === `${PREFIX}typing on` || lowerCmd === `${PREFIX}typing off`) {
                    settings.typingIndicatorEnabled = lowerCmd === `${PREFIX}typing on`;
                    if (settings.typingIndicatorEnabled) settings.recordingIndicatorEnabled = false;
                    await safeSendMessage(remoteJid, {
                        text: settings.typingIndicatorEnabled
                            ? `⌨️ *10s Typing Indicator ON*`
                            : `⚪ *10s Typing Indicator OFF*`
                    }, { quoted: msg });
                    continue;
                }


// ==================== PART 14A OF 15 ====================
                // 🔥pp / 🔥getpp (Download HD Profile Picture)
                if (lowerCmd === `${PREFIX}pp` || lowerCmd === `${PREFIX}getpp` || lowerCmd.startsWith(`${PREFIX}pp `) || lowerCmd.startsWith(`${PREFIX}getpp `)) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const argText = rawCmd.replace(new RegExp(`^${PREFIX}(?:getpp|pp)`, 'i'), '').trim();

                    let targetJid = null;
                    if (argText) {
                        const digits = argText.replace(/\D/g, '');
                        if (digits.length >= 7) targetJid = `${digits}@s.whatsapp.net`;
                    } else if (contextInfo?.participant) {
                        targetJid = contextInfo.participant;
                    } else if (isDM) {
                        targetJid = remoteJid;
                    }

                    if (!targetJid) {
                        await safeSendMessage(remoteJid, {
                            text: `💡 Use *${PREFIX}pp* in a DM, reply to a message, or type *${PREFIX}pp 2547XXXXXXXX*.`
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
                        await safeSendMessage(remoteJid, {
                            image: { url: ppUrl },
                            caption: `🖼️ *Profile Picture* — @${targetJid.split('@')[0]}`,
                            mentions: [targetJid]
                        }, { quoted: msg });
                    } catch {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Could not fetch profile photo (hidden by privacy or not set).`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 🔥tagall & 🔥hidetag (Group Mentions)
                if (lowerCmd === `${PREFIX}tagall` || lowerCmd.startsWith(`${PREFIX}tagall `) || lowerCmd === `${PREFIX}hidetag` || lowerCmd.startsWith(`${PREFIX}hidetag `)) {
                    if (!isGroup) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ *${PREFIX}tagall* and *${PREFIX}hidetag* only work inside a group.`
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
                            const header = customMsg ? `📢 *${customMsg}*\n\n` : `📢 *Group Mention*\n\n`;
                            const mentionList = participants.map((jid) => `• @${jid.split('@')[0]}`).join('\n');
                            await safeSendMessage(remoteJid, {
                                text: `${header}${mentionList}`,
                                mentions: participants
                            });
                        }
                    } catch (err) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Failed to fetch group members: ${err.message}`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 🔥hack (Harmless Animated Prank)
                if (lowerCmd === `${PREFIX}hack` || lowerCmd.startsWith(`${PREFIX}hack `)) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const argText = rawCmd.slice(`${PREFIX}hack`.length).trim();

                    let targetJid = contextInfo?.participant || contextInfo?.mentionedJid?.[0] || (isDM ? remoteJid : null);
                    const targetLabel = targetJid ? `@${targetJid.split('@')[0]}` : (argText || 'Target');
                    const mentions = targetJid ? [targetJid] : [];

                    const stages = [
                        `💻 *Initializing terminal on ${targetLabel}...*\n[██░░░░░░░░] 20%`,
                        `📡 *Scanning local network packets...*\n[█████░░░░░] 50%`,
                        `📂 *Extracting 9,412 secret memes...*\n[████████░░] 80%`,
                        `✅ *Export complete for ${targetLabel}!*\n😂 Relax — just a harmless prank.`
                    ];

                    try {
                        for (let i = 0; i < stages.length; i++) {
                            await safeSendMessage(remoteJid, { text: stages[i], mentions }, i === 0 ? { quoted: msg } : undefined);
                            if (i < stages.length - 1) await sleep(1500);
                        }
                    } catch {}
                    continue;
                }


                // ==================== PART 14B OF 15 ====================
                // 🔥status on / off
                if (lowerCmd === `${PREFIX}status on` || lowerCmd === `${PREFIX}status off`) {
                    settings.autoStatusEnabled = lowerCmd === `${PREFIX}status on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.autoStatusEnabled
                            ? `🟢 *Auto-Status ON* — Viewing & reacting with ${settings.currentStatusEmoji}.`
                            : `⚪ *Auto-Status OFF* — Statuses will stay unviewed.`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥react on / off
                if (lowerCmd === `${PREFIX}react on` || lowerCmd === `${PREFIX}react off`) {
                    settings.autoReactEnabled = lowerCmd === `${PREFIX}react on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.autoReactEnabled
                            ? `🟢 *DM Auto-React ON* — Reacting with ${settings.currentReactionEmoji}.`
                            : `⚪ *DM Auto-React OFF*`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥antidelete on / off
                if (lowerCmd === `${PREFIX}antidelete on` || lowerCmd === `${PREFIX}antidelete off`) {
                    settings.autoDeleteEnabled = lowerCmd === `${PREFIX}antidelete on`;
                    await safeSendMessage(remoteJid, {
                        text: settings.autoDeleteEnabled
                            ? `🟢 *Auto-AntiDelete ON*`
                            : `⚪ *Auto-AntiDelete OFF*`
                    }, { quoted: msg });
                    continue;
                }

                // 🔥statusemoji <emoji>
                if (lowerCmd.startsWith(`${PREFIX}statusemoji`)) {
                    const statusEmojiCandidate = rawCmd.slice(`${PREFIX}statusemoji`.length).trim();
                    if (statusEmojiCandidate && emojiRegex.test(statusEmojiCandidate)) {
                        settings.currentStatusEmoji = statusEmojiCandidate;
                        await safeSendMessage(remoteJid, {
                            text: `🎨 *Status Emoji Updated:* ${settings.currentStatusEmoji}`
                        }, { quoted: msg });
                    } else {
                        await safeSendMessage(remoteJid, {
                            text: `💡 Send a valid emoji, e.g. *${PREFIX}statusemoji ❤️*`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // 🔥antiedit
                if (lowerCmd === `${PREFIX}antiedit`) {
                    const quotedId = getQuotedMessageId(msg.message);
                    if (!quotedId) {
                        await safeSendMessage(remoteJid, {
                            text: `💡 Reply directly to an edited message with *${PREFIX}antiedit*.`
                        }, { quoted: msg });
                        continue;
                    }

                    const saved = messageStore.get(quotedId);
                    if (!saved) {
                        await safeSendMessage(remoteJid, {
                            text: `⚠️ Original message not found (sent before startup or expired after 30 mins).`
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
                            text: `ℹ️ *Message was never edited:*\n${saved.versions[0]}`
                        }, { quoted: msg });
                        continue;
                    }

                    const replyLines = [`🕵️ *Original Message*\n${saved.versions[0]}`];
                    if (saved.versions.length > 2) {
                        const middleEdits = saved.versions.slice(1, -1).map((v, i) => `• Edit ${i + 1}: ${v}`);
                        replyLines.push(`\n*Previous Edits:*\n${middleEdits.join('\n')}`);
                    }

                    await safeSendMessage(remoteJid, { text: replyLines.join('\n') }, { quoted: msg });
                    continue;
                }

                // 🔥emoji <emoji> OR 🔥<emoji>
                const afterPrefix = rawCmd.slice(PREFIX.length).trim();
                const emojiCandidate = afterPrefix.toLowerCase().startsWith('emoji')
                    ? afterPrefix.slice(5).trim()
                    : afterPrefix;

                if (emojiCandidate && emojiRegex.test(emojiCandidate)) {
                    settings.currentReactionEmoji = emojiCandidate;
                    await safeSendMessage(remoteJid, {
                        text: `🎨 *DM Reaction Emoji Updated:* ${settings.currentReactionEmoji}`
                    }, { quoted: msg });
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

            // Only run DM-specific features below
            if (!isDM) continue;

            // 4. Skip offline backlog before replying/reacting
            const msgTimestamp = Number(msg.messageTimestamp) * 1000;
            if (!msgTimestamp || msgTimestamp < onlineSince) continue;

            // 4A. Frustrate Mode: reply to every incoming DM with 10 alien emojis
            if (settings.frustrateEnabled && !isOtherActiveBot) {
                try {
                    await safeSendMessage(remoteJid, { text: FRUSTRATE_REPLY }, { quoted: msg });
                } catch (err) {
                    console.error(`[Bot #${botNumber}] Failed to send frustrate reply:`, err.message);
                }
            }

            // 4B. Show "recording audio..." or "typing..." for 10 seconds when someone texts you
            if (settings.recordingIndicatorEnabled || settings.typingIndicatorEnabled) {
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
    
                
