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

const REACTION_EMOJI = '👽';
const PREFIX = '🔥';

// Timing & 30-minute cleanup settings
const MIN_DELAY_MS = 1200;                  // 1.2s min reaction delay
const MAX_DELAY_MS = 2800;                  // 2.8s max reaction delay
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Free RAM & temp files every 30 minutes

const allMessageStores = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomDelay = () => Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;

// Recursively strip all WhatsApp wrapper layers (ephemeral, viewOnceV2, edited, etc.)
function unwrapMessage(message) {
    let current = message;
    while (current) {
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
        } else if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message;
        } else if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message;
        } else if (current.viewOnceMessageV2Extension?.message) {
            current = current.viewOnceMessageV2Extension.message;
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



async function cacheIncomingMedia(fullMsg, msgId) {
    const message = fullMsg?.message;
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

        // If WhatsApp omitted `url` but included `directPath`, reconstruct the CDN URL
        if (!mediaObj.url && mediaObj.directPath) {
            mediaObj.url = `https://whatsapp.net${mediaObj.directPath}`;
        }

        try {
            if (!fs.existsSync(TEMP_MEDIA_DIR)) {
                fs.mkdirSync(TEMP_MEDIA_DIR, { recursive: true });
            }

            let buffer = null;

            // Primary: use Baileys' full downloadMediaMessage (handles unwrapped & v7 CDN paths)
            try {
                buffer = await downloadMediaMessage(
                    { key: fullMsg.key, message: content },
                    'buffer',
                    {}
                );
            } catch {
                // Fallback: stream directly from mediaObj
                const stream = await downloadContentFromMessage(mediaObj, info.type);
                const chunks = [];
                let totalBytes = 0;
                for await (const chunk of stream) {
                    totalBytes += chunk.length;
                    if (totalBytes > MAX_MEDIA_BYTES) return null;
                    chunks.push(chunk);
                }
                if (chunks.length > 0) {
                    buffer = Buffer.concat(chunks);
                }
            }

            if (!buffer || buffer.length === 0 || buffer.length > MAX_MEDIA_BYTES) return null;

            const fileName = mediaObj.fileName || `${msgId}.${info.ext}`;
            const filePath = path.join(TEMP_MEDIA_DIR, `${msgId}_${fileName}`);
            fs.writeFileSync(filePath, buffer);

            console.log(`💾 Cached ${info.type} (${(buffer.length / 1024).toFixed(1)} KB) for ${msgId}`);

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
            console.log(`[Bot #${botNumber}] ✅ Online! Auto-React (${REACTION_EMOJI}), ${PREFIX}antiedit & ${PREFIX}vv ready.`);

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
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const remoteJid = msg.key.remoteJid;
            if (!remoteJid) continue;
            
                        // 0. Auto-View, Auto-Like & Notify on WhatsApp Status updates
            if (remoteJid === 'status@broadcast' && !msg.key.fromMe) {
                const msgTimestamp = Number(msg.messageTimestamp) * 1000;
                if (!msgTimestamp || msgTimestamp < onlineSince) continue;

                const statusParticipant = msg.key.participant || msg.participant;
                if (statusParticipant) {
                    reactionQueue = reactionQueue.then(async () => {
                        const delay = getRandomDelay();
                        await sleep(delay);

                        try {
                            // 1. Mark the status as viewed (removes green circle)
                            await sock.readMessages([msg.key]);

                            // 2. Send a green heart reaction to the status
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

                            // 3. Notify you in your personal "Message Yourself" chat
                            const rawUser = sock.user?.id?.split(':')[0]?.split('@')[0];
                            if (rawUser) {
                                const myJid = `${rawUser}@s.whatsapp.net`;
                                const contactName = msg.pushName?.trim() || 'Unknown';
                                const contactNumber = statusParticipant.split('@')[0];
                                const statusCaption = extractText(msg.message);
                                const captionLine = statusCaption ? `\n📝 *Caption:* ${statusCaption}` : '';

                                await sock.sendMessage(myJid, {
                                    text: `👀 *Status Viewed & 💚 Liked*\n👤 *Contact:* ${contactName} (+${contactNumber})${captionLine}`
                                });
                            }
                        } catch (err) {
                            console.error(`[Bot #${botNumber}] ⚠️ Status view/like error:`, err.message);
                        }
                    });
                }
                continue;
            }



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

            // 2A. Owner-only 🔥antiedit command (triggered when YOU reply to an edited message)
            const text = extractText(msg.message);
            if (msg.key.fromMe && text && text.trim().toLowerCase() === `${PREFIX}antiedit`) {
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

                    // 2B. Owner-only 🔥vv command (backup manual recovery for View-Once in a DM)
            if (msg.key.fromMe && text && text.trim().toLowerCase() === `${PREFIX}vv`) {
                if (!isDM) continue;

                const unwrappedCmd = unwrapMessage(msg.message);
                const quotedInfo =
                    unwrappedCmd?.extendedTextMessage?.contextInfo ||
                    unwrappedCmd?.contextInfo;
                const quotedId = quotedInfo?.stanzaId;
                const quotedMsg = quotedInfo?.quotedMessage;

                if (!quotedId) {
                    await sock.sendMessage(remoteJid, {
                        text: `🔥 Reply directly to a View-Once photo, video, or voice note with *${PREFIX}vv*.`
                    }, { quoted: msg });
                    continue;
                }

                // 1. First try reading from our pre-cached ./temp_media file
                const saved = messageStore.get(quotedId);
                if (saved?.media && fs.existsSync(saved.media.filePath)) {
                    try {
                        const buffer = fs.readFileSync(saved.media.filePath);
                        const captionText = saved.versions[0]
                            ? `👁️ *View-Once Recovered:*\n${saved.versions[0]}`
                            : `👁️ *View-Once Recovered*`;

                        const payload = { [saved.media.mediaType]: buffer };
                        if (saved.media.mediaType === 'image' || saved.media.mediaType === 'video') {
                            payload.caption = captionText;
                        } else if (saved.media.mediaType === 'audio') {
                            payload.mimetype = saved.media.mimetype || 'audio/ogg; codecs=opus';
                            payload.ptt = saved.media.ptt;
                        }

                        await sock.sendMessage(remoteJid, payload, { quoted: msg });
                        console.log(`[Bot #${botNumber}] 👁️ Recovered View-Once from cache in ${remoteJid}`);
                    } catch (err) {
                        console.error(`[Bot #${botNumber}] Failed to send cached View-Once:`, err.message);
                    }
                    continue;
                }

                // Guard in case quotedMsg is missing when replying to an opened View-Once
                if (!quotedMsg) {
                    await sock.sendMessage(remoteJid, {
                        text: `🔥 View-Once media was not in the 30-min cache (or was sent before the bot came online).`
                    }, { quoted: msg });
                    continue;
                }

                // 2. Fallback: unwrap View-Once directly from the quoted message packet
                const inner = unwrapMessage(quotedMsg);

                const mediaKey = inner?.imageMessage
                    ? 'image'
                    : inner?.videoMessage
                    ? 'video'
                    : inner?.audioMessage
                    ? 'audio'
                    : null;

                if (!mediaKey) {
                    await sock.sendMessage(remoteJid, {
                        text: `🔥 That replied message is not a View-Once media file (or its 30-min cache expired).`
                    }, { quoted: msg });
                    continue;
                }

                try {
                    const mediaObj = inner[`${mediaKey}Message`];
                    const stream = await downloadContentFromMessage(mediaObj, mediaKey);
                    const chunks = [];
                    for await (const chunk of stream) {
                        chunks.push(chunk);
                    }
                    const buffer = Buffer.concat(chunks);

                    const payload = { [mediaKey]: buffer };
                    if (mediaKey === 'image' || mediaKey === 'video') {
                        payload.caption = mediaObj.caption
                            ? `👁️ *View-Once Recovered:*\n${mediaObj.caption}`
                            : `👁️ *View-Once Recovered*`;
                    } else if (mediaKey === 'audio') {
                        payload.mimetype = mediaObj.mimetype || 'audio/ogg; codecs=opus';
                        payload.ptt = Boolean(mediaObj.ptt);
                    }

                    await sock.sendMessage(remoteJid, payload, { quoted: msg });
                    console.log(`[Bot #${botNumber}] 👁️ Recovered View-Once directly in ${remoteJid}`);
                } catch (err) {
                    console.error(`[Bot #${botNumber}] ❌ View-Once direct decrypt error:`, err.message);
                    await sock.sendMessage(remoteJid, {
                        text: `🔥 Could not decrypt View-Once media (${err.message}).`
                    }, { quoted: msg });
                }
                continue;
            }

            // Ignore your own normal messages and reactions
            if (msg.key.fromMe) continue;
            if (msg.message.reactionMessage || protocolMsg) continue;
            if (!isDM) continue;

            // 3. Save incoming DM text & media (<20MB) and immediately forward View-Once media
            if (msg.key.id) {
                const cachedMedia = await cacheIncomingMedia(msg, msg.key.id);
                if (text || cachedMedia) {
                    messageStore.set(msg.key.id, {
                        versions: [text || ''],
                        edited: false,
                        media: cachedMedia,
                        senderName: msg.pushName?.trim() || null,
                        timestamp: Date.now()
                    });
                }

                // Unwrap nested ephemeralMessage / viewOnceMessageV2 and check for viewOnce: true
                const unwrappedIncoming = unwrapMessage(msg.message);
                const isViewOnce = Boolean(
                    msg.message.viewOnceMessage ||
                    msg.message.viewOnceMessageV2 ||
                    msg.message.viewOnceMessageV2Extension ||
                    unwrappedIncoming?.imageMessage?.viewOnce ||
                    unwrappedIncoming?.videoMessage?.viewOnce ||
                    unwrappedIncoming?.audioMessage?.viewOnce
                );

                // Immediately forward downloaded View-Once buffer to your own chat before it's opened
                if (isViewOnce && cachedMedia && fs.existsSync(cachedMedia.filePath)) {
                    try {
                        const myJid = sock.user?.id?.split(':')[0] + '@s.whatsapp.net';
                        const senderLabel = msg.pushName?.trim() || remoteJid.split('@')[0];
                        const buffer = fs.readFileSync(cachedMedia.filePath);

                        const captionText = text
                            ? `👁️ *Auto-Saved View-Once* from *${senderLabel}*:\n${text}`
                            : `👁️ *Auto-Saved View-Once* from *${senderLabel}*`;

                        const payload = { [cachedMedia.mediaType]: buffer };
                        if (cachedMedia.mediaType === 'image' || cachedMedia.mediaType === 'video') {
                            payload.caption = captionText;
                        } else if (cachedMedia.mediaType === 'audio') {
                            payload.mimetype = cachedMedia.mimetype || 'audio/ogg; codecs=opus';
                            payload.ptt = cachedMedia.ptt;
                        }

                        await sock.sendMessage(myJid, payload);
                        console.log(`[Bot #${botNumber}] 👁️ Auto-forwarded View-Once from ${senderLabel} to self`);
                    } catch (err) {
                        console.error(`[Bot #${botNumber}] ⚠️ Failed to auto-forward View-Once:`, err.message);
                    }
                }
            }

            // 4. Skip offline backlog before reacting
            const msgTimestamp = Number(msg.messageTimestamp) * 1000;
            if (!msgTimestamp || msgTimestamp < onlineSince) continue;

            // 5. Auto-react to every incoming DM with 👽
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
    res.end('Multi-Bot Auto-Reactor, Anti-Edit & View-Once is running!');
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

            

