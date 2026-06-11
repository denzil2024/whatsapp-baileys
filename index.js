import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import axios from 'axios';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL;
const logger = pino({ level: 'silent' });

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\n📱 Scan this QR code with your WhatsApp:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('Connection closed. Reconnecting:', shouldReconnect);
      if (shouldReconnect) connectToWhatsApp();
    }

    if (connection === 'open') {
      console.log('✅ WhatsApp connected successfully!');
    }
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue; // ignore our own messages

      const from = msg.key.remoteJid;
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';

      if (!text) continue;

      console.log(`📩 Message from ${from}: ${text}`);

      try {
        // Send to n8n
        const response = await axios.post(N8N_WEBHOOK_URL, {
          from,
          message: text,
          timestamp: msg.messageTimestamp,
        });

        // Send AI reply back to WhatsApp
        const reply = response.data?.reply;
        if (reply) {
          await sock.sendMessage(from, { text: reply });
          console.log(`✅ Replied to ${from}: ${reply}`);
        }
      } catch (err) {
        console.error('Error forwarding to n8n:', err.message);
      }
    }
  });
}

connectToWhatsApp();
