const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys')
const { Boom } = require('@hapi/boom')
const qrcode = require('qrcode-terminal')
const pino = require('pino')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { google } = require('googleapis')
const youtubedl = require('youtube-dl-exec')
const { exec } = require('child_process')
const { promisify } = require('util')
const execAsync = promisify(exec)

// ============================================================
// KONFIGURASI
// ============================================================
// Google Sheets
const GSHEET_CREDENTIALS = path.join(__dirname, 'credentials.json')
const GSHEET_ID = '1tuukxWQTNKURihPJ4V_xjfENYasGAkSs4E_FqDE5zYE'
const GSHEET_NAME = ''
const GSHEET_ENABLED = GSHEET_ID && GSHEET_ID !== 'GANTI_DENGAN_SPREADSHEET_ID_KAMU'

// Owner (format: 628xxx, tanpa +, tanpa spasi, tanpa 0 depan)
// Contoh: nomor 081234567890 → tulis '6281234567890'
const OWNER_NUMBER = '6285183004939'

// Grup notifikasi (opsional, format: '120363xxxxx@g.us', kosongkan '' kalau off)
const NOTIFY_GROUP = ''

// Kirim notifikasi online setiap reconnect? (true) atau hanya startup pertama? (false)
const NOTIFY_ON_EVERY_RECONNECT = true
// ============================================================

const REMINDER_FILE = path.join(__dirname, 'reminders.json')
const KEUANGAN_FILE = path.join(__dirname, 'keuangan.json')
const MAX_REMINDER_MS = 30 * 24 * 60 * 60 * 1000
const MAX_TIMEOUT = 2147483647
const MAX_DOWNLOAD_SIZE = 64 * 1024 * 1024 // 64 MB (batas WhatsApp)

let reminders = loadJSON(REMINDER_FILE, [])
let keuangan = loadJSON(KEUANGAN_FILE, [])
const reminderTimers = new Map()

let sheetsClient = null
let resolvedSheetName = GSHEET_NAME || null

// ============================================================
// UTILITAS UMUM
// ============================================================
function loadJSON(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch { return def }
}
function saveJSON(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)) }
  catch (e) { console.error('Gagal simpan:', e) }
}
function saveReminders() { saveJSON(REMINDER_FILE, reminders) }
function saveKeuangan() { saveJSON(KEUANGAN_FILE, keuangan) }

function formatDuration(ms) {
  const s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const parts = []
  if (d) parts.push(`${d} hari`)
  if (h) parts.push(`${h} jam`)
  if (m) parts.push(`${m} menit`)
  if (sec) parts.push(`${sec} detik`)
  return parts.join(' ') || '0 detik'
}

function formatTanggal(ts) {
  return new Date(ts).toLocaleString('id-ID', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

function formatTanggalShort(ts) {
  return new Date(ts).toLocaleString('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

function toSheetDate(ts) {
  const d = new Date(ts)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

// ============================================================
// REMINDER
// ============================================================
function parseReminderArgs(rest) {
  let m = rest.match(/^(\d{1,2})[:.](\d{2})\s+(.+)$/)
  if (m) {
    const h = parseInt(m[1]), min = parseInt(m[2])
    if (h < 24 && min < 60) {
      const now = new Date()
      const target = new Date()
      target.setHours(h, min, 0, 0)
      if (target <= now) target.setDate(target.getDate() + 1)
      return { target: target.getTime(), ms: target.getTime() - now.getTime(), pesan: m[3] }
    }
  }
  m = rest.match(/^((?:\d+\s*(?:detik|menit|jam|hari|d|h|j|m|s)\s*)+)(.+)$/i)
  if (m) {
    const durStr = m[1]
    const pesan = m[2].trim()
    const regex = /(\d+)\s*(detik|menit|jam|hari|d|h|j|m|s)/gi
    let total = 0, found = false, mm
    while ((mm = regex.exec(durStr)) !== null) {
      found = true
      const val = parseInt(mm[1])
      const unit = mm[2].toLowerCase()
      if (unit === 's' || unit === 'detik') total += val * 1000
      else if (unit === 'm' || unit === 'menit') total += val * 60 * 1000
      else if (unit === 'h' || unit === 'j' || unit === 'jam') total += val * 60 * 60 * 1000
      else if (unit === 'd' || unit === 'hari') total += val * 24 * 60 * 60 * 1000
    }
    if (found && pesan) return { ms: total, target: Date.now() + total, pesan }
  }
  return null
}

function scheduleReminder(sock, reminder) {
  const delay = reminder.target - Date.now()
  if (delay <= 0) return fireReminder(sock, reminder)
  if (delay > MAX_TIMEOUT) {
    const timer = setTimeout(() => scheduleReminder(sock, reminder), MAX_TIMEOUT)
    reminderTimers.set(reminder.id, timer)
    return
  }
  const timer = setTimeout(() => fireReminder(sock, reminder), delay)
  reminderTimers.set(reminder.id, timer)
}

async function fireReminder(sock, reminder) {
  try {
    await sock.sendMessage(reminder.from, {
      text: `⏰ *PENGINGAT*\n\n${reminder.pesan}\n\n_Dijadwalkan: ${formatTanggal(reminder.createdAt)}_`,
    })
  } catch (e) { console.error('Gagal kirim reminder:', e) }
  reminders = reminders.filter(r => r.id !== reminder.id)
  saveReminders()
  reminderTimers.delete(reminder.id)
}

function addReminder(sock, from, target, pesan) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
  const reminder = { id, from, pesan, target, createdAt: Date.now() }
  reminders.push(reminder)
  saveReminders()
  scheduleReminder(sock, reminder)
  return reminder
}

function restoreReminders(sock) {
  const now = Date.now()
  const pending = reminders.filter(r => r.target > now)
  const overdue = reminders.filter(r => r.target <= now)
  if (pending.length || overdue.length) {
    console.log(`🔄 Restore ${pending.length} pengingat aktif, ${overdue.length} terlewat`)
  }
  pending.forEach(r => scheduleReminder(sock, r))
  overdue.forEach(r => fireReminder(sock, r))
}

// ============================================================
// KEUANGAN
// ============================================================
function parseAmount(str) {
  if (!str) return null
  str = str.toLowerCase().replace(/rp\.?/g, '').trim()
  let mult = 1
  let hasSuffix = false
  if (/(k|rb|ribu)$/.test(str)) { mult = 1000; str = str.replace(/(k|rb|ribu)$/, ''); hasSuffix = true }
  else if (/(jt|juta)$/.test(str)) { mult = 1000000; str = str.replace(/(jt|juta)$/, ''); hasSuffix = true }
  if (hasSuffix) {
    str = str.replace(/,/g, '.')
    const dots = (str.match(/\./g) || []).length
    if (dots > 1) str = str.replace(/\./g, '')
  } else {
    str = str.replace(/\./g, '').replace(/,/g, '.')
  }
  const n = parseFloat(str)
  if (isNaN(n) || n <= 0) return null
  return Math.round(n * mult)
}

function formatRupiah(n) {
  return 'Rp ' + Math.round(n).toLocaleString('id-ID')
}

function addTransaksi(from, tipe, jumlah, keterangan) {
  const trx = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 4),
    from, tipe, jumlah, keterangan,
    tanggal: Date.now(),
  }
  keuangan.push(trx)
  saveKeuangan()
  return trx
}

function getSaldo(from) {
  return keuangan
    .filter(t => t.from === from)
    .reduce((s, t) => s + (t.tipe === 'masuk' ? t.jumlah : -t.jumlah), 0)
}

// ============================================================
// GOOGLE SHEETS
// ============================================================
async function initSheets() {
  if (!GSHEET_ENABLED) {
    console.log('ℹ️  Google Sheets tidak dikonfigurasi (GSHEET_ID masih placeholder)')
    return
  }
  try {
    let credentials

    // Prioritas 1: env variable GOOGLE_CREDENTIALS (JSON string)
    if (process.env.GOOGLE_CREDENTIALS) {
      credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS)
      console.log('🔑 Credentials dari env variable')
    }
    // Prioritas 2: file credentials.json
    else if (fs.existsSync(GSHEET_CREDENTIALS)) {
      credentials = JSON.parse(fs.readFileSync(GSHEET_CREDENTIALS, 'utf8'))
      console.log('🔑 Credentials dari file credentials.json')
    } else {
      console.error('❌ Tidak ada credentials (env GOOGLE_CREDENTIALS atau file credentials.json)')
      return
    }

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    })
    sheetsClient = google.sheets({ version: 'v4', auth })
    await getSheetName()
    console.log(`✅ Google Sheets terhubung (tab: "${resolvedSheetName}")`)
  } catch (e) {
    console.error('❌ Gagal init Google Sheets:', e.message)
    sheetsClient = null
  }
}

async function getSheetName() {
  if (resolvedSheetName) return resolvedSheetName
  const res = await sheetsClient.spreadsheets.get({
    spreadsheetId: GSHEET_ID,
    fields: 'sheets.properties.title',
  })
  resolvedSheetName = res.data.sheets[0].properties.title
  return resolvedSheetName
}

async function ensureHeaders() {
  if (!sheetsClient) return
  const name = await getSheetName()
  const res = await sheetsClient.spreadsheets.values.get({
    spreadsheetId: GSHEET_ID,
    range: `${name}!A1:F1`,
  })
  const rows = res.data.values
  if (!rows || !rows.length || !rows[0][0]) {
    await sheetsClient.spreadsheets.values.update({
      spreadsheetId: GSHEET_ID,
      range: `${name}!A1:F1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [['Tanggal', 'Tipe', 'Jumlah', 'Keterangan', 'ID', 'Chat ID']],
      },
    })
    console.log('📊 Header sheet dibuat otomatis')
  }
}

function trxToRow(t) {
  return [toSheetDate(t.tanggal), t.tipe, t.jumlah, t.keterangan, t.id, t.from]
}

async function appendToSheet(trx) {
  if (!sheetsClient) return false
  try {
    const name = await getSheetName()
    await ensureHeaders()
    await sheetsClient.spreadsheets.values.append({
      spreadsheetId: GSHEET_ID,
      range: `${name}!A:F`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [trxToRow(trx)] },
    })
    return true
  } catch (e) {
    console.error('Gagal append ke sheet:', e.message)
    return false
  }
}

async function syncMissingToSheet() {
  if (!sheetsClient) throw new Error('Sheets client belum siap')
  const name = await getSheetName()
  await ensureHeaders()

  const res = await sheetsClient.spreadsheets.values.get({
    spreadsheetId: GSHEET_ID,
    range: `${name}!E:E`,
  })
  const existingIds = new Set((res.data.values || []).slice(1).flat().filter(Boolean))
  const missing = keuangan.filter(t => !existingIds.has(t.id))
  if (!missing.length) return 0

  await sheetsClient.spreadsheets.values.append({
    spreadsheetId: GSHEET_ID,
    range: `${name}!A:F`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: missing.map(trxToRow) },
  })
  return missing.length
}

async function deleteFromSheet(trxId) {
  if (!sheetsClient) return false
  try {
    const name = await getSheetName()
    const res = await sheetsClient.spreadsheets.values.get({
      spreadsheetId: GSHEET_ID,
      range: `${name}!E:E`,
    })
    const values = res.data.values || []
    let rowIndex = -1
    for (let i = 0; i < values.length; i++) {
      if (values[i] && values[i][0] === trxId) {
        rowIndex = i
        break
      }
    }
    if (rowIndex === -1) return false

    const sheetMeta = await sheetsClient.spreadsheets.get({
      spreadsheetId: GSHEET_ID,
      fields: 'sheets.properties',
    })
    const sheet = sheetMeta.data.sheets.find(s => s.properties.title === name)
    const sheetId = sheet.properties.sheetId

    await sheetsClient.spreadsheets.batchUpdate({
      spreadsheetId: GSHEET_ID,
      requestBody: {
        requests: [{
          deleteDimension: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: rowIndex,
              endIndex: rowIndex + 1,
            },
          },
        }],
      },
    })
    return true
  } catch (e) {
    console.error('Gagal hapus di sheet:', e.message)
    return false
  }
}

async function deleteAllFromSheet(from) {
  if (!sheetsClient) return 0
  try {
    const name = await getSheetName()
    const res = await sheetsClient.spreadsheets.values.get({
      spreadsheetId: GSHEET_ID,
      range: `${name}!F:F`,
    })
    const values = res.data.values || []
    const rowsToDelete = []
    for (let i = 1; i < values.length; i++) {
      if (values[i] && values[i][0] === from) {
        rowsToDelete.push(i)
      }
    }
    if (!rowsToDelete.length) return 0

    const sheetMeta = await sheetsClient.spreadsheets.get({
      spreadsheetId: GSHEET_ID,
      fields: 'sheets.properties',
    })
    const sheet = sheetMeta.data.sheets.find(s => s.properties.title === name)
    const sheetId = sheet.properties.sheetId

    const requests = rowsToDelete.reverse().map(idx => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: idx,
          endIndex: idx + 1,
        },
      },
    }))

    await sheetsClient.spreadsheets.batchUpdate({
      spreadsheetId: GSHEET_ID,
      requestBody: { requests },
    })
    return rowsToDelete.length
  } catch (e) {
    console.error('Gagal hapus semua di sheet:', e.message)
    return 0
  }
}

// ============================================================
// DOWNLOADER
// ============================================================
function detectPlatform(url) {
  if (/youtu\.?be/.test(url)) return 'youtube'
  if (/tiktok\.com/.test(url)) return 'tiktok'
  if (/instagram\.com/.test(url)) return 'instagram'
  if (/facebook\.com|fb\.watch/.test(url)) return 'facebook'
  if (/twitter\.com|x\.com/.test(url)) return 'twitter'
  return null
}

async function downloadMedia(url, { audioOnly = false } = {}) {
  const tmpDir = os.tmpdir()
  const base = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  const outputTemplate = path.join(tmpDir, `${base}.%(ext)s`)

  const opts = {
    output: outputTemplate,
    noWarnings: true,
    noPlaylist: true,
  }

  if (audioOnly) {
    opts.format = 'bestaudio[ext=m4a]/bestaudio/best'
  } else {
    opts.format = 'best[ext=mp4][acodec!=none][vcodec!=none]/best[acodec!=none][vcodec!=none]/bv*[height<=720]+ba/b[height<=720]/bv*+ba/b'
    opts.mergeOutputFormat = 'mp4'
  }

  await youtubedl(url, opts)

  const files = fs.readdirSync(tmpDir).filter(f => f.startsWith(base))
  if (!files.length) throw new Error('File hasil download tidak ditemukan')

  const filepath = path.join(tmpDir, files[0])
  const size = fs.statSync(filepath).size
  const buffer = fs.readFileSync(filepath)
  try { fs.unlinkSync(filepath) } catch {}

  return { buffer, size, ext: path.extname(files[0]).slice(1).toLowerCase() }
}

// ============================================================
// AUTO TASKS ON STARTUP
// ============================================================
async function autoUpdateYtdlp() {
  const ytdlpPath = path.join(__dirname, 'node_modules', 'youtube-dl-exec', 'bin', 'yt-dlp.exe')

  if (!fs.existsSync(ytdlpPath)) {
    return { ok: false, reason: 'binary yt-dlp tidak ditemukan' }
  }

  try {
    const { stdout: current } = await execAsync(`"${ytdlpPath}" --version`, { timeout: 10000 })
    const currentVer = current.trim()
    console.log(`🔍 yt-dlp saat ini: ${currentVer}`)

    try {
      await execAsync(`"${ytdlpPath}" --update`, { timeout: 90000 })
      const { stdout: after } = await execAsync(`"${ytdlpPath}" --version`, { timeout: 10000 })
      const afterVer = after.trim()

      if (afterVer !== currentVer) {
        console.log(`✅ yt-dlp updated: ${currentVer} → ${afterVer}`)
        return { ok: true, from: currentVer, to: afterVer }
      }
      console.log(`✅ yt-dlp sudah versi terbaru: ${currentVer}`)
      return { ok: true, from: currentVer, to: afterVer }
    } catch (e) {
      const errMsg = (e.message || '') + (e.stderr || '')
      if (errMsg.includes('frozen')) {
        console.log(`ℹ️  yt-dlp frozen (v${currentVer}), update via npm install`)
        return { ok: true, frozen: true, version: currentVer }
      }
      throw e
    }
  } catch (e) {
    console.error('❌ Auto-update yt-dlp gagal:', e.message)
    return { ok: false, reason: e.message.split('\n')[0] }
  }
}

async function autoSyncKeuangan() {
  if (!GSHEET_ENABLED) return { ok: false, reason: 'Sheets tidak aktif' }
  if (!sheetsClient) return { ok: false, reason: 'Sheets client belum siap' }
  if (!keuangan.length) return { ok: true, synced: 0 }

  try {
    const added = await syncMissingToSheet()
    console.log(`📊 Auto-sync keuangan: ${added} transaksi baru`)
    return { ok: true, synced: added }
  } catch (e) {
    console.error('❌ Auto-sync gagal:', e.message)
    return { ok: false, reason: e.message }
  }
}

async function notifyBotOnline(sock) {
  const targets = []

  if (OWNER_NUMBER) {
    const jid = OWNER_NUMBER.includes('@')
      ? OWNER_NUMBER
      : `${OWNER_NUMBER}@s.whatsapp.net`
    targets.push(jid)
  }

  if (NOTIFY_GROUP) {
    targets.push(NOTIFY_GROUP)
  }

  if (!targets.length) {
    console.log('ℹ️  OWNER_NUMBER & NOTIFY_GROUP kosong, notifikasi di-skip')
    return
  }

  const now = new Date().toLocaleString('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

  const activeReminders = reminders.filter(r => r.target > Date.now()).length
  const totalTrx = keuangan.length

  const msg =
    `✅ *BOT TELAH AKTIF*\n\n` +
    `🕐 ${now}\n\n` +
    `*Status:*\n` +
    `• ⏰ Reminder aktif: ${activeReminders}\n` +
    `• 💰 Total transaksi: ${totalTrx}\n` +
    `• 📊 Google Sheets: ${sheetsClient ? '✅ Terhubung' : '❌ Tidak aktif'}\n` +
    `• 📥 Downloader: ✅ Siap\n\n` +
    `_Ketik !menu untuk lihat daftar perintah._`

  for (const jid of targets) {
    try {
      await sock.sendMessage(jid, { text: msg })
      console.log(`📱 Notifikasi online terkirim ke ${jid}`)
    } catch (e) {
      console.error(`❌ Gagal kirim ke ${jid}:`, e.message)
    }
  }
}

async function runStartupTasks(sock) {
  console.log('🚀 Menjalankan auto-tasks...')
  const startTime = Date.now()

  restoreReminders(sock)
  const syncResult = await autoSyncKeuangan()
  const ytdlpResult = await autoUpdateYtdlp()

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
  console.log(`✅ Auto-tasks selesai dalam ${elapsed}s`)

  // Log ringkasan (tidak kirim WA — WA notif sudah di notifyBotOnline)
  console.log(`   ⏰ Reminder aktif: ${reminders.filter(r => r.target > Date.now()).length}`)
  console.log(`   📊 Keuangan sync: ${syncResult.ok ? (syncResult.synced || 0) + ' baru' : syncResult.reason}`)
  console.log(`   📥 yt-dlp: ${ytdlpResult.ok ? (ytdlpResult.frozen ? 'frozen v' + ytdlpResult.version : 'v' + ytdlpResult.to) : ytdlpResult.reason}`)
}

// ============================================================
// BOT
// ============================================================
let firstConnect = true

async function startBot() {
  await initSheets()

  // Periodic yt-dlp check setiap 24 jam (sekali saja)
  if (!global.__ytdlpInterval) {
    global.__ytdlpInterval = setInterval(() => {
      console.log('🔄 Periodic yt-dlp check...')
      autoUpdateYtdlp().catch(() => {})
    }, 24 * 60 * 60 * 1000)
  }

  const { state, saveCreds } = await useMultiFileAuthState('auth_info')
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update
    if (qr) qrcode.generate(qr, { small: true })

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      const reason = lastDisconnect?.error?.message || 'unknown'
      console.log(`❌ Koneksi tertutup | code=${code} | reason=${reason}`)

      const shouldReconnect =
        lastDisconnect?.error instanceof Boom &&
        code !== DisconnectReason.loggedOut
      if (shouldReconnect) {
        console.log('🔄 Reconnecting dalam 3 detik...')
        setTimeout(() => startBot(), 3000)
      } else {
        console.log('❌ Logout. Hapus folder auth_info lalu scan ulang.')
      }
    } else if (connection === 'open') {
      console.log('✅ Bot terhubung ke WhatsApp')

      // Auto-tasks (restore reminder, sync keuangan, cek yt-dlp)
      runStartupTasks(sock).catch(e => console.error('Auto-tasks error:', e))

      // Notifikasi bot online
      const shouldNotify = NOTIFY_ON_EVERY_RECONNECT || firstConnect
      if (shouldNotify) {
        setTimeout(() => {
          notifyBotOnline(sock).catch(e => console.error('Notify error:', e))
        }, 2000)
      }
      firstConnect = false
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    const msg = messages[0]
    if (!msg.message || msg.key.fromMe) return

    const from = msg.key.remoteJid
    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ''
    ).trim()

    if (!text) return
    await handleMessage(sock, from, text, msg)
  })
}

async function handleMessage(sock, from, text, msg) {
  const lower = text.toLowerCase()
  const reply = (t) => sock.sendMessage(from, { text: t }, { quoted: msg })

  // ===== UMUM =====
  if (lower === '!ping') return reply('🏓 Pong!')
  if (lower === '!halo') return reply('GW AKTIF YA NJING')

  if (lower === '!menu' || lower === '!bantuan' || lower === '!help') {
    return reply(
      `*🤖 MENU BOT*\n\n` +
      `*Umum*\n` +
      `• !ping — cek bot hidup\n` +
      `• !halo — sapa bot\n` +
      `• !menu — tampilkan menu\n\n` +
      `*⏰ Pengingat*\n` +
      `• !ingatkan <waktu> <pesan>\n` +
      `• !jadwal — lihat pengingat\n` +
      `• !hapus <id> — hapus pengingat\n` +
      `• !hapussemua — hapus semua\n\n` +
      `*💰 Keuangan*\n` +
      `• !catat <masuk|keluar> <jumlah> <ket>\n` +
      `• !saldo — lihat saldo\n` +
      `• !riwayat [n] — n transaksi terakhir\n` +
      `• !laporan [bulan] [tahun]\n` +
      `• !hapusuang <id> — hapus transaksi\n` +
      `• !resetuang — hapus semua\n\n` +
      `*📊 Google Sheets*\n` +
      `• !sheet — link spreadsheet\n` +
      `• !sync — kirim transaksi lama ke sheet\n` +
      `• !testsheet — cek koneksi sheet\n\n` +
      `*📥 Downloader*\n` +
      `• !dl <url> — download otomatis\n` +
      `• !yt <url> — YouTube video\n` +
      `• !yta <url> — YouTube audio\n` +
      `• !tiktok <url> — TikTok\n` +
      `• !ig <url> — Instagram\n` +
      `• !mp3 <url> — audio saja\n\n` +
      `*Contoh:*\n` +
      `!catat keluar 50k Makan siang\n` +
      `!catat masuk 2jt Gaji\n` +
      `!dl https://youtu.be/xxxxx`
    )
  }

  // ===== REMINDER =====
  if (lower.startsWith('!ingatkan')) {
    const rest = text.slice('!ingatkan'.length).trim()
    if (!rest) {
      return reply(
        `📝 *Cara pakai:*\n!ingatkan <waktu> <pesan>\n\n` +
        `*Contoh:*\n• !ingatkan 10m Minum obat\n• !ingatkan 2j Rapat\n• !ingatkan 14:30 Meeting\n• !ingatkan 1 hari Bayar tagihan\n\n` +
        `*Satuan:* s/detik, m/menit, h/j/jam, d/hari`
      )
    }
    const parsed = parseReminderArgs(rest)
    if (!parsed) return reply('❌ Format waktu tidak valid.\nContoh: `!ingatkan 10m Minum obat`')
    if (parsed.ms > MAX_REMINDER_MS) return reply('❌ Maksimal 30 hari ke depan.')
    if (parsed.ms < 1000) return reply('❌ Minimal 1 detik.')

    const r = addReminder(sock, from, parsed.target, parsed.pesan)
    return reply(
      `✅ *Pengingat dibuat!*\n\n` +
      `📝 ${parsed.pesan}\n` +
      `⏰ ${formatTanggal(parsed.target)}\n` +
      `⏳ ${formatDuration(parsed.ms)} lagi\n` +
      `🆔 \`${r.id}\``
    )
  }

  if (lower === '!jadwal' || lower === '!list') {
    const mine = reminders.filter(r => r.from === from).sort((a, b) => a.target - b.target)
    if (!mine.length) return reply('📭 Belum ada pengingat aktif.')
    let out = `📋 *DAFTAR PENGINGAT* (${mine.length})\n\n`
    mine.forEach((r, i) => {
      out += `${i + 1}. ${r.pesan}\n   ⏰ ${formatTanggal(r.target)}\n   ⏳ ${formatDuration(r.target - Date.now())} lagi\n   🆔 \`${r.id}\`\n\n`
    })
    return reply(out + `_Hapus: !hapus <id>_`)
  }

  if (lower.startsWith('!hapus ')) {
    const id = text.slice('!hapus '.length).trim()
    const r = reminders.find(x => x.id === id && x.from === from)
    if (!r) return reply('❌ Pengingat tidak ditemukan.')
    if (reminderTimers.has(id)) {
      clearTimeout(reminderTimers.get(id))
      reminderTimers.delete(id)
    }
    reminders = reminders.filter(x => x.id !== id)
    saveReminders()
    return reply(`✅ Pengingat dihapus:\n"${r.pesan}"`)
  }

  if (lower === '!hapussemua') {
    const mine = reminders.filter(r => r.from === from)
    if (!mine.length) return reply('📭 Tidak ada pengingat untuk dihapus.')
    mine.forEach(r => {
      if (reminderTimers.has(r.id)) {
        clearTimeout(reminderTimers.get(r.id))
        reminderTimers.delete(r.id)
      }
    })
    reminders = reminders.filter(r => r.from !== from)
    saveReminders()
    return reply(`✅ ${mine.length} pengingat dihapus.`)
  }

  // ===== KEUANGAN =====
  if (lower.startsWith('!catat')) {
    const rest = text.slice('!catat'.length).trim()
    const m = rest.match(/^(masuk|keluar|in|out|pemasukan|pengeluaran)\s+(\S+)(?:\s+(.+))?$/i)
    if (!m) {
      return reply(
        `📝 *Cara pakai:*\n!catat <masuk|keluar> <jumlah> <keterangan>\n\n` +
        `*Contoh:*\n• !catat masuk 500000 gaji\n• !catat keluar 50k makan siang\n• !catat keluar 1,5jt bayar kos\n\n` +
        `*Satuan:* k/rb/ribu = ribu, jt/juta = juta`
      )
    }

    let tipe = m[1].toLowerCase()
    if (tipe === 'in' || tipe === 'pemasukan') tipe = 'masuk'
    if (tipe === 'out' || tipe === 'pengeluaran') tipe = 'keluar'

    const jumlah = parseAmount(m[2])
    if (!jumlah) return reply('❌ Jumlah tidak valid.\nContoh: `!catat keluar 50k makan`')

    const keterangan = (m[3] || 'tanpa keterangan').trim()
    const trx = addTransaksi(from, tipe, jumlah, keterangan)
    const saldo = getSaldo(from)
    const emoji = tipe === 'masuk' ? '💰' : '💸'

    let extra = ''
    if (GSHEET_ENABLED) {
      const ok = await appendToSheet(trx)
      extra = ok ? '\n📊 Tersimpan ke Google Sheets' : '\n⚠️ Gagal kirim ke Sheets (tersimpan lokal)'
    }

    return reply(
      `${emoji} *${tipe === 'masuk' ? 'Pemasukan' : 'Pengeluaran'} dicatat!*\n\n` +
      `📝 ${keterangan}\n` +
      `💵 ${formatRupiah(jumlah)}\n` +
      `📅 ${formatTanggalShort(trx.tanggal)}\n` +
      `🆔 \`${trx.id}\`${extra}\n\n` +
      `💼 *Saldo sekarang:* ${formatRupiah(saldo)}`
    )
  }

  if (lower === '!saldo' || lower === '!uang') {
    const mine = keuangan.filter(t => t.from === from)
    if (!mine.length) return reply('📭 Belum ada transaksi.\nMulai: `!catat masuk 100k gaji`')
    const masuk = mine.filter(t => t.tipe === 'masuk').reduce((s, t) => s + t.jumlah, 0)
    const keluar = mine.filter(t => t.tipe === 'keluar').reduce((s, t) => s + t.jumlah, 0)
    const saldo = masuk - keluar
    return reply(
      `💼 *SALDO KEUANGAN*\n\n` +
      `💰 Total masuk: ${formatRupiah(masuk)}\n` +
      `💸 Total keluar: ${formatRupiah(keluar)}\n` +
      `━━━━━━━━━━━━━━\n` +
      `💵 *Saldo: ${formatRupiah(saldo)}*\n\n` +
      `📊 ${mine.length} transaksi tercatat`
    )
  }

  if (lower.startsWith('!riwayat')) {
    const arg = text.slice('!riwayat'.length).trim()
    const n = parseInt(arg) || 10
    const mine = keuangan
      .filter(t => t.from === from)
      .sort((a, b) => b.tanggal - a.tanggal)
      .slice(0, n)
    if (!mine.length) return reply('📭 Belum ada transaksi.')
    let out = `📋 *RIWAYAT TRANSAKSI* (${mine.length} terakhir)\n\n`
    mine.forEach((t, i) => {
      const emoji = t.tipe === 'masuk' ? '💰' : '💸'
      const sign = t.tipe === 'masuk' ? '+' : '-'
      out += `${i + 1}. ${emoji} ${sign}${formatRupiah(t.jumlah)}\n   📝 ${t.keterangan}\n   📅 ${formatTanggalShort(t.tanggal)}\n   🆔 \`${t.id}\`\n\n`
    })
    return reply(out + `_Hapus: !hapusuang <id>_`)
  }

  if (lower.startsWith('!laporan')) {
    const args = text.slice('!laporan'.length).trim().split(/\s+/).filter(Boolean)
    const now = new Date()
    let bulan = now.getMonth() + 1
    let tahun = now.getFullYear()
    if (args[0]) bulan = parseInt(args[0])
    if (args[1]) tahun = parseInt(args[1])
    if (!bulan || bulan < 1 || bulan > 12) return reply('❌ Bulan harus 1–12.\nContoh: `!laporan 11 2025`')

    const start = new Date(tahun, bulan - 1, 1).getTime()
    const end = new Date(tahun, bulan, 1).getTime()
    const mine = keuangan.filter(t => t.from === from && t.tanggal >= start && t.tanggal < end)

    const namaBulan = new Date(tahun, bulan - 1).toLocaleString('id-ID', { month: 'long' })
    if (!mine.length) return reply(`📭 Belum ada transaksi di ${namaBulan} ${tahun}.`)

    const masuk = mine.filter(t => t.tipe === 'masuk').reduce((s, t) => s + t.jumlah, 0)
    const keluar = mine.filter(t => t.tipe === 'keluar').reduce((s, t) => s + t.jumlah, 0)
    const netto = masuk - keluar

    const perHari = {}
    mine.forEach(t => {
      const d = new Date(t.tanggal).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' })
      if (!perHari[d]) perHari[d] = []
      perHari[d].push(t)
    })

    let out = `📊 *LAPORAN ${namaBulan.toUpperCase()} ${tahun}*\n\n`
    out += `💰 Masuk: ${formatRupiah(masuk)}\n`
    out += `💸 Keluar: ${formatRupiah(keluar)}\n`
    out += `━━━━━━━━━━━━━━\n`
    out += `${netto >= 0 ? '✅' : '⚠️'} *${netto >= 0 ? 'Surplus' : 'Defisit'}: ${formatRupiah(Math.abs(netto))}*\n\n`
    out += `📅 *Detail Harian:*\n`
    Object.entries(perHari).forEach(([d, list]) => {
      out += `\n_${d}_\n`
      list.forEach(t => {
        const emoji = t.tipe === 'masuk' ? '💰' : '💸'
        out += `${emoji} ${t.keterangan}: ${formatRupiah(t.jumlah)}\n`
      })
    })
    return reply(out)
  }

  if (lower.startsWith('!hapusuang ')) {
    const id = text.slice('!hapusuang '.length).trim()
    const idx = keuangan.findIndex(t => t.id === id && t.from === from)
    if (idx === -1) return reply('❌ Transaksi tidak ditemukan.')
    const trx = keuangan[idx]
    keuangan.splice(idx, 1)
    saveKeuangan()

    let sheetInfo = ''
    if (GSHEET_ENABLED && sheetsClient) {
      const ok = await deleteFromSheet(id)
      sheetInfo = ok ? '\n📊 Dihapus dari Google Sheets' : '\n⚠️ Tidak ditemukan di Sheets'
    }

    return reply(`✅ Transaksi dihapus:\n${trx.keterangan} — ${formatRupiah(trx.jumlah)}${sheetInfo}`)
  }

  if (lower === '!resetuang') {
    const mine = keuangan.filter(t => t.from === from)
    if (!mine.length) return reply('📭 Tidak ada transaksi.')
    keuangan = keuangan.filter(t => t.from !== from)
    saveKeuangan()

    let sheetInfo = ''
    if (GSHEET_ENABLED && sheetsClient) {
      const deleted = await deleteAllFromSheet(from)
      sheetInfo = deleted > 0 ? `\n📊 ${deleted} baris dihapus dari Google Sheets` : '\n⚠️ Tidak ada baris di Sheets'
    }

    return reply(`✅ ${mine.length} transaksi dihapus.${sheetInfo}`)
  }

  // ===== GOOGLE SHEETS =====
  if (lower === '!sheet') {
    if (!GSHEET_ENABLED) return reply('❌ Google Sheets belum dikonfigurasi.\nEdit `GSHEET_ID` di `index.js`.')
    return reply(`📊 *Google Sheet Keuangan:*\nhttps://docs.google.com/spreadsheets/d/${GSHEET_ID}/edit`)
  }

  if (lower === '!testsheet') {
    if (!GSHEET_ENABLED) return reply('❌ Google Sheets belum dikonfigurasi.')
    if (!sheetsClient) return reply('❌ Sheets client belum siap. Cek log terminal.')
    try {
      await ensureHeaders()
      const name = await getSheetName()
      return reply(`✅ Google Sheets terhubung!\n📄 Tab: "${name}"\n🔗 https://docs.google.com/spreadsheets/d/${GSHEET_ID}/edit`)
    } catch (e) {
      return reply(`❌ Error: ${e.message}`)
    }
  }

  if (lower === '!sync') {
    if (!GSHEET_ENABLED) return reply('❌ Google Sheets belum dikonfigurasi.')
    if (!sheetsClient) return reply('❌ Sheets client belum siap.')
    if (!keuangan.length) return reply('📭 Tidak ada transaksi untuk disinkron.')
    await reply(`🔄 Sinkronisasi ${keuangan.length} transaksi...`)
    try {
      const added = await syncMissingToSheet()
      if (added === 0) return reply('✅ Semua transaksi sudah ada di sheet (tidak ada yang baru).')
      return reply(`✅ ${added} transaksi berhasil dikirim ke Google Sheets.\n🔗 https://docs.google.com/spreadsheets/d/${GSHEET_ID}/edit`)
    } catch (e) {
      return reply(`❌ Gagal sync: ${e.message}`)
    }
  }

  // ===== DOWNLOADER =====
  if (/^!(dl|yt|tiktok|ig|mp3|yta)\s+/i.test(text)) {
    const match = text.match(/^!(\w+)\s+(.+)$/i)
    const cmd = match[1].toLowerCase()
    const url = match[2].trim()
    const audioOnly = cmd === 'mp3' || cmd === 'yta'

    if (!/^https?:\/\//i.test(url)) {
      return reply('❌ URL tidak valid.\nContoh: `!dl https://youtube.com/watch?v=...`')
    }

    const platform = detectPlatform(url)
    if (!platform) {
      return reply('❌ Platform tidak didukung.\nDidukung: YouTube, TikTok, Instagram, Facebook, Twitter/X')
    }

    if (cmd === 'yt' && platform !== 'youtube') return reply('❌ Command !yt hanya untuk YouTube.')
    if (cmd === 'tiktok' && platform !== 'tiktok') return reply('❌ Command !tiktok hanya untuk TikTok.')
    if (cmd === 'ig' && platform !== 'instagram') return reply('❌ Command !ig hanya untuk Instagram.')

    const status = await reply(`⏳ Mengunduh dari ${platform}...\n_Mohon tunggu, bisa 10–60 detik_`)

    try {
      const media = await downloadMedia(url, { audioOnly })

      if (media.size > MAX_DOWNLOAD_SIZE) {
        return reply(`❌ File terlalu besar (${(media.size / 1024 / 1024).toFixed(1)} MB).\nMaksimal 64 MB.`)
      }

      if (audioOnly) {
        await sock.sendMessage(from, {
          audio: media.buffer,
          mimetype: 'audio/mp4',
          fileName: `audio.${media.ext}`,
        }, { quoted: msg })
      } else {
        await sock.sendMessage(from, {
          video: media.buffer,
          mimetype: 'video/mp4',
          caption: `✅ ${platform.toUpperCase()} — ${(media.size / 1024 / 1024).toFixed(1)} MB`,
        }, { quoted: msg })
      }

      try { await sock.sendMessage(from, { delete: status.key }) } catch {}
    } catch (e) {
      console.error('Download error:', e.message)
      return reply(
        `❌ Gagal download: ${e.message}\n\n` +
        `*Solusi:*\n` +
        `• Coba \`!yta <url>\` (audio saja)\n` +
        `• Install ffmpeg → bisa download kualitas tinggi\n` +
        `• Update yt-dlp: reinstall \`npm install youtube-dl-exec\`\n\n` +
        `_Kalau video private/region-lock, tidak bisa diunduh._`
      )
    }
  }
}

startBot()