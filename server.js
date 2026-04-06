const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ─── CORS: izinkan semua origin ──────────────────────────────────────────────
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ─── State Global ───────────────────────────────────────────────────────────
let browserInstance = null;
let isRunning = false;
let isStopped = false;
let currentCsvPath = null;
let currentImagePath = null; // path gambar yang akan dikirim ke semua kontak

// ─── Multer: upload CSV ──────────────────────────────────────────────────────
const csvStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `contacts_${Date.now()}.csv`);
  }
});
const uploadCsv = multer({
  storage: csvStorage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'text/csv' || file.originalname.endsWith('.csv')) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file CSV yang diperbolehkan'));
    }
  }
});

// ─── Multer: upload 1 Gambar ─────────────────────────────────────────────────
const imageStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads', 'images');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    // Simpan dengan nama unik agar tidak bentrok
    const ext = path.extname(file.originalname);
    cb(null, `broadcast_${Date.now()}${ext}`);
  }
});
const uploadImage = multer({
  storage: imageStorage,
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar (jpg, png, gif, webp) yang diperbolehkan'));
    }
  }
});

// ─── Helper: broadcast log ke semua WebSocket client ────────────────────────
const broadcast = (type, message) => {
  const payload = JSON.stringify({ type, message, time: new Date().toLocaleTimeString('id-ID') });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
  console.log(`[${type.toUpperCase()}] ${message}`);
};

// ─── Helper: hapus file CSV ──────────────────────────────────────────────────
const deleteCsv = (filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      broadcast('info', '🗑️ File CSV berhasil dihapus');
    }
  } catch (e) {
    broadcast('warn', `⚠️ Gagal hapus CSV: ${e.message}`);
  }
};

// ─── Helper: hapus gambar ────────────────────────────────────────────────────
const deleteImage = (filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      broadcast('info', '🗑️ File gambar berhasil dihapus');
    }
  } catch (e) {
    broadcast('warn', `⚠️ Gagal hapus gambar: ${e.message}`);
  }
};

// ─── Helper: sleep ───────────────────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─── Helper: jeda dengan countdown (menit) ──────────────────────────────────
const sleepWithCountdown = async (totalMs, label) => {
  const intervalMs = 60000; // update setiap 1 menit
  let remaining = totalMs;
  while (remaining > 0) {
    if (isStopped) break;
    const menit = Math.ceil(remaining / 60000);
    broadcast('warn', `⏸️ ${label} — lanjut dalam ${menit} menit...`);
    const wait = Math.min(intervalMs, remaining);
    await sleep(wait);
    remaining -= wait;
  }
};

// Helper: ketik pesan dengan support newline (Shift+Enter)
const typeMessage = async (page, text, delay = 15) => {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      await page.keyboard.type(lines[i], { delay });
    }
    if (i < lines.length - 1) {
      // Shift+Enter untuk newline tanpa kirim
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
      await new Promise(r => setTimeout(r, 50));
    }
  }
};

// ─── Helper: kembali ke home WA ─────────────────────────────────────────────
const backToHome = async (page) => {
  try {
    await page.goto('https://web.whatsapp.com', {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });
    await page.waitForSelector('#side', { timeout: 60000 });
    await sleep(3000);
    broadcast('info', '🏠 Kembali ke home');
  } catch (e) {
    broadcast('warn', '⚠️ Gagal balik ke home, tunggu 5 detik...');
    await sleep(5000);
  }
};

// ─── Helper: kirim teks saja ─────────────────────────────────────────────────
const sendTextOnly = async (page, message) => {
  await page.waitForSelector('div[data-tab="10"][contenteditable="true"]', { timeout: 60000 });
  await sleep(1000);
  await page.click('div[data-tab="10"][contenteditable="true"]');
  await sleep(800);
  await typeMessage(page, message);
  await sleep(800);
  await page.waitForSelector('button[data-tab="11"]', { timeout: 15000 });
  await sleep(500);
  await page.click('button[data-tab="11"]');
  await sleep(1500);
};

// ─── Helper: kirim gambar + caption ─────────────────────────────────────────
const sendImageWithCaption = async (page, imagePath, caption) => {
  broadcast('info', '📋 Copy gambar ke clipboard via PowerShell...');

  // Copy gambar ke clipboard menggunakan PowerShell (Windows)
  const { execSync } = require('child_process');
  const absPath = path.resolve(imagePath);
  try {
    // Ganti backslash jadi forward slash agar aman di PowerShell
    const safePath = absPath.replace(/\\/g, '/');
    execSync(
      `powershell -command "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Clipboard]::SetImage([System.Drawing.Image]::FromFile('${safePath}'))"`,
      { timeout: 10000 }
    );
    broadcast('info', '✅ Gambar berhasil di-copy ke clipboard');
  } catch (e) {
    throw new Error('Gagal copy ke clipboard: ' + e.message);
  }

  await sleep(1000);

  // Fokus ke input chat lalu Ctrl+V
  await page.waitForSelector('div[data-tab="10"][contenteditable="true"]', { timeout: 15000 });
  await page.click('div[data-tab="10"][contenteditable="true"]');
  await sleep(1000);

  // Bawa browser ke foreground dulu biar focused
  await page.bringToFront();
  await sleep(500);

  await page.keyboard.down('Control');
  await page.keyboard.press('v');
  await page.keyboard.up('Control');
  broadcast('info', '📋 Paste gambar...');
  await sleep(4000);

  // Tunggu preview muncul
  await page.waitForSelector('p._aupe', { timeout: 15000 });
  await sleep(1000);

  // Ketik caption
  if (caption && caption.trim() !== '') {
    await page.click('p._aupe');
    await sleep(500);
    await typeMessage(page, caption);
    await sleep(1000);
    broadcast('info', '✏️ Caption diketik');
  }

  // Klik Send - coba berbagai selector
  const sendSelector = await Promise.race([
    page.waitForSelector('div[role="button"][aria-label="Send"]', { timeout: 8000 }).then(() => 'div[role="button"][aria-label="Send"]'),
    page.waitForSelector('button[data-tab="11"]', { timeout: 8000 }).then(() => 'button[data-tab="11"]'),
    page.waitForSelector('span[data-icon="send"]', { timeout: 8000 }).then(() => 'span[data-icon="send"]'),
    page.waitForSelector('span[data-icon="wds-ic-send-filled"]', { timeout: 8000 }).then(() => 'span[data-icon="wds-ic-send-filled"]'),
  ]).catch(() => null);

  if (!sendSelector) throw new Error('Tombol Send tidak ditemukan setelah paste gambar');

  await sleep(500);
  await page.click(sendSelector);
  await sleep(4000);
  broadcast('info', '📤 Gambar terkirim');
};

// ─── Core: jalankan puppeteer ────────────────────────────────────────────────
const runPuppeteer = async (csvPath, imagePath) => {
  isRunning = true;
  isStopped = false;

  // ─── Konfigurasi anti-spam ───────────────────────────────────────────────
  const BATCH_SIZE = 25;          // jeda setiap sekian nomor terkirim
  const PAUSE_DURATION = 20 * 60 * 1000; // 20 menit dalam ms

  try {
    broadcast('info', '🔄 Membuka WhatsApp Web...');
    if (imagePath) {
      broadcast('info', `🖼️ Mode: Gambar + Caption (${path.basename(imagePath)})`);
    } else {
      broadcast('info', '💬 Mode: Teks saja');
    }
    broadcast('info', `🛡️ Anti-spam: jeda 20 menit setiap ${BATCH_SIZE} pesan terkirim`);

        browserInstance = await puppeteer.launch({
      executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      headless: false,
      slowMo: 80,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--unsafely-treat-insecure-origin-as-secure=https://web.whatsapp.com', '--allow-clipboard-read-write']
    });

    const page = await browserInstance.newPage();
    await page.setViewport({ width: 1366, height: 768 });
    await page.setDefaultTimeout(180000);

    // Grant clipboard permission
    const context = browserInstance.defaultBrowserContext();
    await context.overridePermissions('https://web.whatsapp.com', ['clipboard-read', 'clipboard-write']);

    await page.goto('https://web.whatsapp.com', {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });

    broadcast('qr', '📷 Silakan scan QR Code di browser yang terbuka...');
    await page.waitForSelector('#side', { timeout: 180000 });
    await sleep(5000);
    broadcast('success', '🚀 Login sukses! Mulai baca CSV...');

    // Baca CSV
    const contacts = await new Promise((resolve, reject) => {
      const rows = [];
      fs.createReadStream(csvPath)
        .pipe(csv({
          mapHeaders: ({ header }) => header.replace(/^\uFEFF/, '').trim()
        }))
        .on('data', row => rows.push(row))
        .on('end', () => {
          if (rows.length > 0) {
            console.log('📋 Sample row pertama:', rows[0]);
            broadcast('info', `📋 Kolom terdeteksi: ${Object.keys(rows[0]).join(', ')}`);
          }
          resolve(rows);
        })
        .on('error', reject);
    });

    broadcast('info', `📱 Total kontak: ${contacts.length} nomor`);

    let successCount = 0; // counter pesan yang berhasil terkirim

    for (let i = 0; i < contacts.length; i++) {
      if (isStopped) {
        broadcast('warn', '🛑 Dihentikan oleh user');
        break;
      }

      const { phone, name, message } = contacts[i];

      if (!phone || !name || !message) {
        broadcast('warn', `⚠️ Baris ${i+1} skip: kolom tidak lengkap`);
        continue;
      }

      broadcast('info', `[${i+1}/${contacts.length}] Kirim ke: ${name} (${phone})`);

      try {
        await page.goto(`https://web.whatsapp.com/send?phone=${phone.trim()}`, {
          waitUntil: 'domcontentloaded',
          timeout: 60000
        });

        await page.waitForSelector('#main', { timeout: 60000 });
        await sleep(3000);

        if (isStopped) {
          broadcast('warn', '🛑 Dihentikan oleh user');
          break;
        }

        // Cek popup nomor invalid
        const isInvalid = await page.$('div[data-animate-modal-popup="true"]');
        if (isInvalid) {
          broadcast('warn', `⚠️ Nomor tidak valid → ${name} (${phone})`);
          await sleep(2000);
          await backToHome(page);
          continue;
        }

        // Kirim gambar + caption ATAU teks saja
        if (imagePath && fs.existsSync(imagePath)) {
          await sendImageWithCaption(page, imagePath, message.trim());
          broadcast('success', `✅ Berhasil (gambar+caption) → ${name}`);
        } else {
          await sendTextOnly(page, message.trim());
          broadcast('success', `✅ Berhasil (teks) → ${name}`);
        }

        successCount++;

        // ─── Jeda anti-spam setiap BATCH_SIZE pesan terkirim ──────────────
        if (successCount % BATCH_SIZE === 0 && i < contacts.length - 1) {
          broadcast('warn', `🛡️ Sudah ${successCount} pesan terkirim — jeda 20 menit untuk menghindari spam...`);
          await sleepWithCountdown(PAUSE_DURATION, `Jeda anti-spam (batch ke-${Math.floor(successCount / BATCH_SIZE)})`);
          if (isStopped) {
            broadcast('warn', '🛑 Dihentikan saat jeda');
            break;
          }
          broadcast('info', '▶️ Melanjutkan pengiriman...');
        }
        // ──────────────────────────────────────────────────────────────────

        const delay = Math.floor(Math.random() * 2000) + 3000;
        broadcast('info', `⏳ Delay ${Math.round(delay/1000)} detik...`);
        await sleep(delay);

      } catch (error) {
        broadcast('error', `❌ Gagal → ${name}: ${error.message}`);
        await backToHome(page);
      }
    }

    if (!isStopped) {
      broadcast('done', `🎉 Semua pesan selesai dikirim! Total terkirim: ${successCount} pesan`);
    }

  } catch (err) {
    broadcast('error', `💥 Error fatal: ${err.message}`);
  } finally {
    if (browserInstance) {
      try { await browserInstance.close(); } catch (_) {}
      browserInstance = null;
    }
    deleteCsv(csvPath);
    deleteImage(imagePath);
    currentCsvPath = null;
    currentImagePath = null;
    isRunning = false;
    isStopped = false;
    broadcast('status', 'idle');
  }
};

// ─── Routes ──────────────────────────────────────────────────────────────────

// Upload CSV
app.post('/upload', uploadCsv.single('csv'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'File CSV tidak ditemukan' });
  currentCsvPath = req.file.path;
  res.json({ success: true, filename: req.file.filename });
});

// Upload 1 Gambar (opsional)
app.post('/upload-image', uploadImage.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'File gambar tidak ditemukan' });
  // Hapus gambar lama jika ada
  if (currentImagePath && fs.existsSync(currentImagePath)) {
    fs.unlinkSync(currentImagePath);
  }
  currentImagePath = req.file.path;
  broadcast('info', `🖼️ Gambar terupload: ${req.file.originalname}`);
  res.json({ success: true, filename: req.file.filename });
});

// Hapus gambar (jika user tidak jadi pakai gambar)
app.delete('/upload-image', (req, res) => {
  deleteImage(currentImagePath);
  currentImagePath = null;
  res.json({ success: true, message: 'Gambar dihapus' });
});

// START
app.post('/start', (req, res) => {
  if (isRunning) return res.status(400).json({ error: 'Sudah berjalan' });
  if (!currentCsvPath) return res.status(400).json({ error: 'Upload CSV dulu' });
  res.json({ success: true, message: 'Memulai proses...' });
  runPuppeteer(currentCsvPath, currentImagePath); // imagePath bisa null = kirim teks saja
});

// STOP
app.post('/stop', async (req, res) => {
  if (!isRunning) return res.status(400).json({ error: 'Tidak ada proses yang berjalan' });
  isStopped = true;
  broadcast('warn', '🛑 Menghentikan proses...');
  if (browserInstance) {
    try { await browserInstance.close(); } catch (_) {}
    browserInstance = null;
  }
  res.json({ success: true, message: 'Proses dihentikan' });
});

// Status
app.get('/status', (req, res) => {
  res.json({
    isRunning,
    hasCsv: !!currentCsvPath,
    hasImage: !!currentImagePath,
    imageName: currentImagePath ? path.basename(currentImagePath) : null
  });
});

// ─── WebSocket connection ─────────────────────────────────────────────────────
wss.on('connection', (ws) => {
  console.log('🔌 Client WebSocket terhubung');
  ws.send(JSON.stringify({
    type: 'status',
    message: isRunning ? 'running' : 'idle',
    time: new Date().toLocaleTimeString('id-ID')
  }));
});

// ─── Start server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`✅ Server berjalan di http://localhost:${PORT}`);
  console.log(`📡 WebSocket aktif di ws://localhost:${PORT}`);
});