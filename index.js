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
const TEMP_MEDIA_DIR = './temp_media';
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20MB safety cap

const DEFAULT_REACTION_EMOJI = '👽';
const DEFAULT_STATUS_EMOJI = '💚';
const PREFIX = '🔥';

// Timing & 30-minute cleanup settings
const MIN_DELAY_MS = 1200;                  // 1.2s min reaction delay
const MAX_DELAY_MS = 2800;                  // 2.8s max reaction delay
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Free RAM & temp files every 30 minutes

const allMessageStores = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomDelay = () => Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;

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

function getQuotedMessageId(message) {
    if (!message) return null;
    const content = unwrapMessage(message);
    return (
        content?.extendedTextMessage?.contextInfo?.stanzaId ||
        content?.contextInfo?.stanzaId ||
        null
    );
}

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

//part 2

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




//part 3


async function startBotInstance(botNumber, sessionId) {
    const sessionDir = restoreSession(botNumber, sessionId);
    if (!sessionDir) return;

    let onlineSince = Date.now();
    let reactionQueue = Promise.resolve();
    let keepAliveTimer = null;

    // Isolated per-account runtime settings (each SESSION_ID has its own independent settings)
    let botActive = true;                  // Master power switch (ON initially)
    let ghostModeEnabled = false;          // Ghost mode (hides Online & blocks blue ticks)
    let recordingIndicatorEnabled = false; // OFF initially (10s "recording audio...")
    let typingIndicatorEnabled = false;    // OFF initially (10s "typing...")
    let autoStatusEnabled = false;         // OFF initially (auto-view & like status)
    let autoReactEnabled = true;           // ON initially (DM auto-reactions)
    let autoDeleteEnabled = true;          // ON initially (recover deleted messages)
    let currentReactionEmoji = DEFAULT_REACTION_EMOJI;
    let currentStatusEmoji = DEFAULT_STATUS_EMOJI;
    const botStartTime = Date.now();
    const viewedStatuses = new Set();
    const botSentIds = new Set();          // Tracks bot-sent messages so bots never trigger on each other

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


    //part 4


    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // Listen to both 'notify' and 'append' so no status updates are ever skipped
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const remoteJid = msg.key.remoteJid;
            if (!remoteJid) continue;

            // Master silence gate: if botActive is false, do nothing except listen for owner wake-up command
            if (!botActive && !msg.key.fromMe) continue;

            // 0. Auto-View & Auto-Like WhatsApp Status (OFF initially, silent—no DM notifications)
            if (remoteJid === 'status@broadcast') {
                if (!botActive || !autoStatusEnabled || msg.key.fromMe) continue;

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

                            // 2. React with currentStatusEmoji
                            await sock.sendMessage(
                                'status@broadcast',
                                {
                                    react: {
                                        text: currentStatusEmoji,
                                        key: msg.key
                                    }
                                },
                                {
                                    statusJidList: [statusParticipant]
                                }
                            );

                            console.log(`[Bot #${botNumber}] 👀 Viewed & ${currentStatusEmoji} Liked status from ${statusParticipant}`);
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


//part 5

               // 1A. Intercept incoming edit packets silently (all Baileys v7 formats)
            const editedWrapper = msg.message.editedMessage?.message?.protocolMessage;
            const protocolMsg = msg.message.protocolMessage || editedWrapper;
            const isEditPacket =
                protocolMsg &&
                (protocolMsg.type === 14 || protocolMsg.type === 'MESSAGE_EDIT') &&
                protocolMsg.key?.id;

            if (isEditPacket) {
                if (botActive) {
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
                if (!botActive || !autoDeleteEnabled) continue;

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



            //part 6

            const text = extractText(msg.message);

            // Ignore messages generated automatically by this bot instance
            if (msg.key.id && botSentIds.has(msg.key.id)) continue;

            // Public Command: 🔥menu (works for everyone while bot is awake, or for you anytime)
            if (text && (botActive || msg.key.fromMe)) {
                const normalizedMenuCheck = text.trim().replace(/\s+/g, '').toLowerCase();
                if (normalizedMenuCheck === `${PREFIX}menu`) {
                    const menuText = [
                        `🤖 *BOT CONTROL MENU*`,
                        ``,
                        `🌐 *Public Commands:*`,
                        `• *${PREFIX}menu* — Show this command list`,
                        ``,
                        `🔐 *Owner Commands:*`,
                        `• *${PREFIX}bot on / off* — Wake up or silence the bot completely`,
                        `• *${PREFIX}wake* — Ping Render server URL to keep it awake`,
                        `• *${PREFIX}ghost on / off* — Ghost mode (hide Online & block blue ticks)`,
                        `• *${PREFIX}rec on / off* — Toggle 10s "recording audio..." on DMs`,
                        `• *${PREFIX}typing on / off* — Toggle 10s "typing..." on DMs`,
                        `• *${PREFIX}save* — Reply to any status photo/video to save it`,
                        `• *${PREFIX}clear* — Wipe RAM message cache & temp media now`,
                        `• *${PREFIX}ping* — Check bot speed & uptime`,
                        `• *${PREFIX}pp* (or *${PREFIX}getpp*) — Download profile picture`,
                        `• *${PREFIX}tagall* / *${PREFIX}hidetag <msg>* — Mention all group members`,
                        `• *${PREFIX}hack* — Animated prank (sends each prank step separately)`,
                        `• *${PREFIX}status on / off* — Toggle Auto-Status View & Like`,
                        `• *${PREFIX}statusemoji ❤️* — Change status reaction emoji`,
                        `• *${PREFIX}react on / off* — Toggle DM auto-reactions`,
                        `• *${PREFIX}emoji ❤️* (or *${PREFIX}❤️*) — Change DM reaction emoji`,
                        `• *${PREFIX}antidelete on / off* — Toggle deleted message recovery`,
                        `• *${PREFIX}antiedit* — Reply to an edited message to reveal original`,
                        ``,
                        `📊 *Live Status (Bot #${botNumber}):*`,
                        `• *Bot Power:* ${botActive ? '✅ ACTIVE' : '🔇 SILENT'}`,
                        `• *Ghost Mode:* ${ghostModeEnabled ? '👻 ON' : '⏸️ OFF'}`,
                        `• *10s Recording:* ${recordingIndicatorEnabled ? '🎙️ ON' : '⏸️ OFF'}`,
                        `• *10s Typing:* ${typingIndicatorEnabled ? '⌨️ ON' : '⏸️ OFF'}`,
                        `• *Auto-Status:* ${autoStatusEnabled ? '✅ ON' : '⏸️ OFF'} (${currentStatusEmoji})`,
                        `• *DM Auto-React:* ${autoReactEnabled ? '✅ ON' : '⏸️ OFF'} (${currentReactionEmoji})`,
                        `• *Auto-AntiDelete:* ${autoDeleteEnabled ? '✅ ON' : '⏸️ OFF'}`
                    ].join('\n');

                    const sentMenu = await sock.sendMessage(remoteJid, { text: menuText }, { quoted: msg });
                    if (sentMenu?.key?.id) botSentIds.add(sentMenu.key.id);
                    continue;
                }
            }

            // 2. Strict Owner-only Commands (ONLY runs on the specific account that typed the command)
            const isStrictOwner = Boolean(msg.key.fromMe) && !msg.status;
            if (isStrictOwner && text && text.trim().startsWith(PREFIX)) {
                const rawCmd = text.trim();
                const lowerCmd = rawCmd.toLowerCase();
                const emojiRegex = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*)$/u;

                // 20. Master Switch: 🔥bot off / 🔥bot on (total silence)
                if (lowerCmd === `${PREFIX}bot off` || lowerCmd === `${PREFIX}bot on`) {
                    botActive = lowerCmd === `${PREFIX}bot on`;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: botActive
                            ? `✅ *Bot #${botNumber} is now AWAKE* — all active features resumed.`
                            : `🔇 *Bot #${botNumber} is now COMPLETELY SILENT* — doing nothing until you type *${PREFIX}bot on*.`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    console.log(`[Bot #${botNumber}] 🔌 Master switch set to ${botActive ? 'ON' : 'OFF (SILENT)'}`);
                    continue;
                }


            //part 7

                                // 2A. 🔥wake (Ping Render server URL to prevent sleep)
                if (lowerCmd === `${PREFIX}wake`) {
                    const targetUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
                    if (!targetUrl) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `⚠️ *RENDER_EXTERNAL_URL* is not set in your Render environment variables. Add it so the bot can ping itself every 10 mins!`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }
                    try {
                        const res = await fetch(targetUrl);
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🚀 *Render Server Awake!*\n🌐 *URL:* ${targetUrl}\n📡 *Status:* ${res.status} OK`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    } catch (err) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `⚠️ *Ping Failed:* ${err.message}`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    }
                    continue;
                }

                // 2B. 🔥clear (Immediately wipe RAM message cache & ./temp_media files)
                if (lowerCmd === `${PREFIX}clear`) {
                    const msgCount = messageStore.size;
                    messageStore.clear();

                    let fileCount = 0;
                    if (fs.existsSync(TEMP_MEDIA_DIR)) {
                        for (const file of fs.readdirSync(TEMP_MEDIA_DIR)) {
                            fs.unlinkSync(path.join(TEMP_MEDIA_DIR, file));
                            fileCount++;
                        }
                    }

                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: `🧹 *Cache Cleared!*\n• Freed *${msgCount}* stored messages\n• Deleted *${fileCount}* temporary media files`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    continue;
                }

                // 2C. 🔥save (Reply to any status photo or video to download it to your chat)
                if (lowerCmd === `${PREFIX}save`) {
                    const unwrappedCmd = unwrapMessage(msg.message);
                    const contextInfo = unwrappedCmd?.extendedTextMessage?.contextInfo || unwrappedCmd?.contextInfo;
                    const quotedMsg = contextInfo?.quotedMessage;

                    if (!quotedMsg) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Reply directly to a WhatsApp status photo or video with *${PREFIX}save*.`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }

                    const inner = unwrapMessage(quotedMsg);
                    const mediaType = inner?.imageMessage ? 'image' : inner?.videoMessage ? 'video' : null;

                    if (!mediaType) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 That replied status does not contain a downloadable photo or video.`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }

                    try {
                        const buffer = await downloadMediaMessage(
                            { key: { remoteJid: 'status@broadcast', id: contextInfo.stanzaId }, message: inner },
                            'buffer',
                            {}
                        );
                        const myJid = `${sock.user?.id?.split(':')[0]?.split('@')[0]}@s.whatsapp.net`;
                        const caption = inner[`${mediaType}Message`]?.caption || '📥 *Saved Status*';

                        const sentMedia = await sock.sendMessage(myJid, {
                            [mediaType]: buffer,
                            caption
                        });
                        if (sentMedia?.key?.id) botSentIds.add(sentMedia.key.id);
                        console.log(`[Bot #${botNumber}] 📥 Saved status ${mediaType} to self`);
                    } catch (err) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Could not download status media (${err.message}).`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    }
                    continue;
                }

                // 2D. 🔥ghost on / off (Hide online presence & block read receipts/blue ticks)
                if (lowerCmd === `${PREFIX}ghost on` || lowerCmd === `${PREFIX}ghost off`) {
                    ghostModeEnabled = lowerCmd === `${PREFIX}ghost on`;
                    if (ghostModeEnabled) {
                        await sock.sendPresenceUpdate('unavailable').catch(() => {});
                    }
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: ghostModeEnabled
                            ? `👻 *Ghost Mode is now ON* — Online status hidden & blue ticks blocked.`
                            : `👁️ *Ghost Mode is now OFF* — Normal presence restored.`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    continue;
                }

                // 2E. 🔥rec on / off (Toggle 10-second "recording audio..." presence on incoming DMs)
                if (lowerCmd === `${PREFIX}rec on` || lowerCmd === `${PREFIX}rec off`) {
                    recordingIndicatorEnabled = lowerCmd === `${PREFIX}rec on`;
                    if (recordingIndicatorEnabled) typingIndicatorEnabled = false;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: recordingIndicatorEnabled
                            ? `🎙️ *10s Recording Indicator is now ON* for incoming DMs.`
                            : `⏸️ *10s Recording Indicator is now OFF*.`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    continue;
                }

                // 2F. 🔥typing on / off (Toggle 10-second "typing..." presence on incoming DMs)
                if (lowerCmd === `${PREFIX}typing on` || lowerCmd === `${PREFIX}typing off`) {
                    typingIndicatorEnabled = lowerCmd === `${PREFIX}typing on`;
                    if (typingIndicatorEnabled) recordingIndicatorEnabled = false;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: typingIndicatorEnabled
                            ? `⌨️ *10s Typing Indicator is now ON* for incoming DMs.`
                            : `⏸️ *10s Typing Indicator is now OFF*.`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    continue;
                }

                // 2G. 🔥ping (Speed & Uptime)
                if (lowerCmd === `${PREFIX}ping`) {
                    const start = Date.now();
                    const sentMsg = await sock.sendMessage(remoteJid, { text: '🏓 Pinging...' }, { quoted: msg });
                    if (sentMsg?.key?.id) botSentIds.add(sentMsg.key.id);
                    const latency = Date.now() - start;

                    const totalSeconds = Math.floor((Date.now() - botStartTime) / 1000);
                    const hours = Math.floor(totalSeconds / 3600);
                    const minutes = Math.floor((totalSeconds % 3600) / 60);
                    const seconds = totalSeconds % 60;

                    await sock.sendMessage(remoteJid, {
                        text: `🏓 *Pong!*\n⚡ *Speed:* ${latency}ms\n⏱️ *Uptime:* ${hours}h ${minutes}m ${seconds}s`,
                        edit: sentMsg.key
                    });
                    continue;
                }


                //part 8
                                // 2H. 🔥pp / 🔥getpp (Download HD Profile Picture)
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
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Use *${PREFIX}pp* inside a DM, reply to someone's message, or type *${PREFIX}pp 2547XXXXXXXX*.`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }

                    try {
                        const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
                        const sentPp = await sock.sendMessage(remoteJid, {
                            image: { url: ppUrl },
                            caption: `🖼️ *Profile Picture* (@${targetJid.split('@')[0]})`,
                            mentions: [targetJid]
                        }, { quoted: msg });
                        if (sentPp?.key?.id) botSentIds.add(sentPp.key.id);
                        console.log(`[Bot #${botNumber}] 🖼️ Downloaded profile picture for ${targetJid}`);
                    } catch (err) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Could not fetch profile picture (the user may have hidden their DP or has no profile photo).`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    }
                    continue;
                }

                // 2I. 🔥tagall & 🔥hidetag (Group Mention Commands — works even if not admin)
                if (lowerCmd === `${PREFIX}tagall` || lowerCmd.startsWith(`${PREFIX}tagall `) || lowerCmd === `${PREFIX}hidetag` || lowerCmd.startsWith(`${PREFIX}hidetag `)) {
                    if (!remoteJid.endsWith('@g.us')) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 *${PREFIX}tagall* and *${PREFIX}hidetag* can only be used inside a WhatsApp group.`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }

                    try {
                        const groupMetadata = await sock.groupMetadata(remoteJid);
                        const participants = groupMetadata.participants.map((p) => p.id);
                        const isHidden = lowerCmd.startsWith(`${PREFIX}hidetag`);
                        const customMsg = rawCmd.replace(new RegExp(`^${PREFIX}(?:tagall|hidetag)`, 'i'), '').trim();

                        if (isHidden) {
                            const sentTag = await sock.sendMessage(remoteJid, {
                                text: customMsg || '📢 *Attention everyone!*',
                                mentions: participants
                            });
                            if (sentTag?.key?.id) botSentIds.add(sentTag.key.id);
                        } else {
                            const header = customMsg ? `📢 *${customMsg}*\n\n` : `📢 *Group Mention:*\n\n`;
                            const mentionList = participants.map((jid) => `• @${jid.split('@')[0]}`).join('\n');
                            const sentTag = await sock.sendMessage(remoteJid, {
                                text: `${header}${mentionList}`,
                                mentions: participants
                            });
                            if (sentTag?.key?.id) botSentIds.add(sentTag.key.id);
                        }
                        console.log(`[Bot #${botNumber}] 📢 Tagged ${participants.length} members in ${groupMetadata.subject}`);
                    } catch (err) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Could not fetch group members (${err.message}).`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    }
                    continue;
                }

                // 2J. 🔥hack (Harmless Animated Prank — sends each prank step as its own separate message)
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
                            const sentStep = await sock.sendMessage(
                                remoteJid,
                                { text: stages[i], mentions },
                                i === 0 ? { quoted: msg } : undefined
                            );
                            if (sentStep?.key?.id) botSentIds.add(sentStep.key.id);
                            if (i < stages.length - 1) {
                                await sleep(1500);
                            }
                        }
                    } catch (err) {
                        console.error(`[Bot #${botNumber}] ⚠️ Hack prank error:`, err.message);
                    }
                    continue;
                }


                //part 9

                             // 2K. 🔥status on / off
                if (lowerCmd === `${PREFIX}status on` || lowerCmd === `${PREFIX}status off`) {
                    autoStatusEnabled = lowerCmd === `${PREFIX}status on`;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: autoStatusEnabled
                            ? `✅ *Auto-Status is now ON* (viewing & reacting with ${currentStatusEmoji}).`
                            : `⏸️ *Auto-Status is now OFF* (statuses will keep green rings).`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    console.log(`[Bot #${botNumber}] 🔄 Auto-Status set to ${autoStatusEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2L. 🔥react on / off
                if (lowerCmd === `${PREFIX}react on` || lowerCmd === `${PREFIX}react off`) {
                    autoReactEnabled = lowerCmd === `${PREFIX}react on`;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: autoReactEnabled
                            ? `✅ *DM Auto-React is now ON* (reacting with ${currentReactionEmoji}).`
                            : `⏸️ *DM Auto-React is now OFF*.`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    console.log(`[Bot #${botNumber}] 🔄 DM Auto-React set to ${autoReactEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2M. 🔥antidelete on / off
                if (lowerCmd === `${PREFIX}antidelete on` || lowerCmd === `${PREFIX}antidelete off`) {
                    autoDeleteEnabled = lowerCmd === `${PREFIX}antidelete on`;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: autoDeleteEnabled
                            ? `✅ *Auto-AntiDelete is now ON* (recovering deleted messages & media).`
                            : `⏸️ *Auto-AntiDelete is now OFF*.`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    console.log(`[Bot #${botNumber}] 🔄 Auto-AntiDelete set to ${autoDeleteEnabled ? 'ON' : 'OFF'}`);
                    continue;
                }

                // 2N. 🔥statusemoji <emoji>
                if (lowerCmd.startsWith(`${PREFIX}statusemoji`)) {
                    const statusEmojiCandidate = rawCmd.slice(`${PREFIX}statusemoji`.length).trim();
                    if (statusEmojiCandidate && emojiRegex.test(statusEmojiCandidate)) {
                        currentStatusEmoji = statusEmojiCandidate;
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `✅ Status reaction emoji updated to ${currentStatusEmoji}`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        console.log(`[Bot #${botNumber}] 🎨 Status emoji changed to ${currentStatusEmoji}`);
                    } else {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Send a valid emoji like: *${PREFIX}statusemoji ❤️*`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    }
                    continue;
                }

                // 2O. 🔥antiedit
                if (lowerCmd === `${PREFIX}antiedit`) {
                    const quotedId = getQuotedMessageId(msg.message);

                    if (!quotedId) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Reply directly to an edited message with *${PREFIX}antiedit* to see the original text.`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }

                    const saved = messageStore.get(quotedId);
                    if (!saved) {
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 Original message not found (sent before bot came online or cleared after 30 mins).`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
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
                        const sentRes = await sock.sendMessage(remoteJid, {
                            text: `🔥 That message was never edited.\n*Message:* ${saved.versions[0]}`
                        }, { quoted: msg });
                        if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                        continue;
                    }

                    const originalText = saved.versions[0];
                    const replyLines = [`🕵️ *Original Message:*\n${originalText}`];

                    if (saved.versions.length > 2) {
                        const middleEdits = saved.versions.slice(1, -1).map((v, i) => `• Edit ${i + 1}: ${v}`);
                        replyLines.push(`\n*Previous Edits:*\n${middleEdits.join('\n')}`);
                    }

                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: replyLines.join('\n')
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    continue;
                }

                // 2P. 🔥emoji <emoji> OR 🔥<emoji> (change DM reaction emoji dynamically)
                const afterPrefix = rawCmd.slice(PREFIX.length).trim();
                const emojiCandidate = afterPrefix.toLowerCase().startsWith('emoji')
                    ? afterPrefix.slice(5).trim()
                    : afterPrefix;

                if (emojiCandidate && emojiRegex.test(emojiCandidate)) {
                    currentReactionEmoji = emojiCandidate;
                    const sentRes = await sock.sendMessage(remoteJid, {
                        text: `✅ DM auto-reaction emoji updated to ${currentReactionEmoji}`
                    }, { quoted: msg });
                    if (sentRes?.key?.id) botSentIds.add(sentRes.key.id);
                    console.log(`[Bot #${botNumber}] 🎨 Reaction emoji changed to ${currentReactionEmoji}`);
                    continue;
                }
            }



            //part10
            // Ignore your own normal messages and reactions
            if (msg.key.fromMe) continue;
            if (msg.message.reactionMessage || protocolMsg) continue;
            if (!isDM) continue;
            if (!botActive) continue;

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

            // 4. Skip offline backlog before presence/reacting
            const msgTimestamp = Number(msg.messageTimestamp) * 1000;
            if (!msgTimestamp || msgTimestamp < onlineSince) continue;

            // 4B. Show "recording audio..." or "typing..." for 10 seconds when someone texts you
            if (recordingIndicatorEnabled || typingIndicatorEnabled) {
                const presenceType = recordingIndicatorEnabled ? 'recording' : 'composing';
                (async () => {
                    try {
                        await sock.sendPresenceUpdate(presenceType, remoteJid);
                        await sleep(10000); // 10 seconds
                        await sock.sendPresenceUpdate('paused', remoteJid);
                        if (ghostModeEnabled) {
                            await sock.sendPresenceUpdate('unavailable').catch(() => {});
                        }
                    } catch {}
                })();
            }

            // 5. Auto-react to every incoming DM if enabled
            if (!autoReactEnabled) continue;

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
                    if (ghostModeEnabled) {
                        await sock.sendPresenceUpdate('unavailable').catch(() => {});
                    }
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

            

                

                



