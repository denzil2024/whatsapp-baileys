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
const PORT = process.env.PORT || 3000;
const logger = pino({ level: 'silent' });

let sock;
let latestQR = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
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

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const replyTo = msg.key.remoteJid; // where the reply goes (may be a @lid chat)
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';

      if (!text) continue;

      // WhatsApp's privacy IDs (@lid) hide the phone number. Prefer the real
      // phone-number fields Baileys exposes; fall back to the chat id.
      const phoneSource =
        msg.key.senderPn || msg.key.participantPn || msg.key.remoteJid;
      const phone = String(phoneSource).replace(/[^0-9]/g, '');

      // Logged so we can confirm which field actually holds the number.
      console.log('🔑 msg.key:', JSON.stringify(msg.key));
      console.log(`📩 Message from ${phone} (chat ${replyTo}): ${text}`);

      try {
        const response = await axios.post(N8N_WEBHOOK_URL, {
          from: phone,
          message: text,
          timestamp: msg.messageTimestamp,
        });

        const reply = response.data?.reply;
        if (reply) {
          // Human-like behaviour: mark read, show "typing...", wait 30-75s, then send.
          const delayMs = Math.floor(30000 + Math.random() * 45000);
          console.log(`⏳ Waiting ${Math.round(delayMs / 1000)}s before replying to ${phone}`);

          await sock.readMessages([msg.key]);
          await sock.sendPresenceUpdate('composing', replyTo);

          const typingTimer = setInterval(() => {
            sock.sendPresenceUpdate('composing', replyTo).catch(() => {});
          }, 8000);

          await sleep(delayMs);

          clearInterval(typingTimer);
          await sock.sendPresenceUpdate('paused', replyTo);

          await sock.sendMessage(replyTo, { text: reply });
          console.log(`✅ Replied to ${phone}`);
        }
      } catch (err) {
        console.error('Error forwarding to n8n:', err.message);
      }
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
