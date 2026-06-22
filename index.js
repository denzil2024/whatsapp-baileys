import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import axios from 'axios';
import pino from 'pino';
import QRCode from 'qrcode';
import http from 'http';

const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL;
const BACKFILL_WEBHOOK_URL = process.env.BACKFILL_WEBHOOK_URL; // set only when backfilling
// Team numbers (254 format, comma separated) the bot must NEVER reply to or log.
const TEAM_NUMBERS = (process.env.SALESLADY_NUMBERS || '')
  .split(',')
  .map((s) => s.replace(/\D/g, ''))
  .filter(Boolean);
const PORT = process.env.PORT || 3000;
const logger = pino({ level: 'silent' });

let sock;
let latestQR = null;
const backfilled = new Set();
const processedMessages = new Set(); // remembers handled message IDs to avoid double replies

// Debounce: buffer a person's rapid-fire messages, then send to n8n as ONE.
const pending = new Map(); // phone -> { texts, replyTo, msgKey, ts, timer }
const DEBOUNCE_MS = 7000;  // wait 7s for more messages before replying once

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Send the combined message to n8n and deliver the reply (human-like delay).
async function flushToN8n(phone, replyTo, message, msgKey, ts) {
  try {
    const response = await axios.post(N8N_WEBHOOK_URL, {
      from: phone,
      message,
      timestamp: ts,
    });

    const reply = response.data?.reply;
    if (reply) {
      // Human-like: total wait 30-60s, show "typing..." only the last 5-8s.
      const delayMs = Math.floor(30000 + Math.random() * 30000);
      const typingMs = Math.floor(5000 + Math.random() * 3000);
      const silentMs = Math.max(0, delayMs - typingMs);
      console.log(`⏳ Waiting ${Math.round(delayMs / 1000)}s (typing last ${Math.round(typingMs / 1000)}s) before replying to ${phone}`);

      if (msgKey) await sock.readMessages([msgKey]);
      await sleep(silentMs);

      await sock.sendPresenceUpdate('composing', replyTo);
      await sleep(typingMs);
      await sock.sendPresenceUpdate('paused', replyTo);

      await sock.sendMessage(replyTo, { text: reply });
      console.log(`✅ Replied to ${phone}`);
    } else {
      console.log(`🤐 No reply sent to ${phone} (empty reply)`);
    }
  } catch (err) {
    console.error('Error forwarding to n8n:', err.message);
  }
}

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    syncFullHistory: true,
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      latestQR = qr;
      console.log('QR code ready. Visit your service URL to scan.');
    }

    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('Connection closed. Reconnecting:', shouldReconnect);
      if (shouldReconnect) connectToWhatsApp();
    }

    if (connection === 'open') {
      latestQR = null;
      console.log('✅ WhatsApp connected successfully!');
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // ONE-TIME BACKFILL: only runs when BACKFILL_WEBHOOK_URL is set.
  if (BACKFILL_WEBHOOK_URL) {
    sock.ev.on('messaging-history.set', async ({ messages }) => {
      if (!messages?.length) return;
      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        const jid = msg.key.remoteJid || '';
        if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) continue;
        const phoneSource = msg.key.senderPn || jid;
        const phone = String(phoneSource).replace(/[^0-9]/g, '');
        if (!phone || backfilled.has(phone)) continue;
        backfilled.add(phone);
        try {
          await axios.post(BACKFILL_WEBHOOK_URL, { from: phone });
          console.log(`📥 Backfilled ${phone} (total ${backfilled.size})`);
        } catch (err) {
          console.error('Backfill error:', err.message);
        }
      }
    });
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const replyTo = msg.key.remoteJid; // where the reply goes (may be a @lid chat)

      // Ignore group chats and status broadcasts. Only handle 1-on-1 chats.
      if (!replyTo || replyTo.endsWith('@g.us') || replyTo.includes('broadcast')) {
        console.log(`👥 Ignoring group/broadcast: ${replyTo}`);
        continue;
      }

      // Skip any message we have already handled (prevents double replies).
      const msgId = msg.key.id;
      if (msgId) {
        if (processedMessages.has(msgId)) continue;
        processedMessages.add(msgId);
        if (processedMessages.size > 1000) {
          const recent = Array.from(processedMessages).slice(-500);
          processedMessages.clear();
          recent.forEach((id) => processedMessages.add(id));
        }
      }

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';

      if (!text) continue;

      const phoneSource =
        msg.key.senderPn || msg.key.participantPn || msg.key.remoteJid;
      const phone = String(phoneSource).replace(/[^0-9]/g, '');

      // Only reply to Kenyan numbers. Ignore any foreign number.
      if (!phone.startsWith('254')) {
        console.log(`🌍 Ignoring foreign number ${phone}`);
        continue;
      }

      // Never engage our own team. Their replies to lead notifications must be ignored.
      if (TEAM_NUMBERS.includes(phone)) {
        console.log(`👮 Ignoring message from team member ${phone}`);
        continue;
      }

      console.log(`📩 Message from ${phone} (chat ${replyTo}): ${text}`);

      // Buffer rapid-fire messages: wait DEBOUNCE_MS for more, then send as ONE.
      const buf = pending.get(phone) || { texts: [], replyTo, msgKey: msg.key, ts: msg.messageTimestamp, timer: null };
      buf.texts.push(text);
      buf.replyTo = replyTo;
      buf.msgKey = msg.key;
      buf.ts = msg.messageTimestamp;
      if (buf.timer) clearTimeout(buf.timer);
      buf.timer = setTimeout(() => {
        pending.delete(phone);
        flushToN8n(phone, buf.replyTo, buf.texts.join('\n'), buf.msgKey, buf.ts);
      }, DEBOUNCE_MS);
      pending.set(phone, buf);
    }
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/qr') {
    if (latestQR) {
      const qrImage = await QRCode.toDataURL(latestQR);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body style="text-align:center;padding:40px"><h2>Scan with WhatsApp</h2><img src="${qrImage}" style="width:300px"/><p>Refresh if expired</p></body></html>`);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body style="text-align:center;padding:40px"><h2>✅ WhatsApp Connected</h2><p>No QR needed.</p></body></html>');
    }
  } else if (req.method === 'POST' && req.url === '/send') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { to, message } = JSON.parse(body);
        const jid = to.replace(/\D/g, '') + '@s.whatsapp.net';
        await sock.sendMessage(jid, { text: message });
        res.writeHead(200);
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  } else {
    res.writeHead(200);
    res.end('Baileys WhatsApp Service Running');
  }
});

server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});

connectToWhatsApp();
