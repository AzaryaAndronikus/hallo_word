const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const dbPath = path.join(__dirname, 'accounting.db');
const db = new DatabaseSync(dbPath);

// Aktifkan WAL mode dan busy_timeout agar aman terhadap akses bersamaan
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');

// Inisialisasi tabel
db.exec(`
  CREATE TABLE IF NOT EXISTS akun (
    kode TEXT PRIMARY KEY,
    nama TEXT NOT NULL,
    boleh_jurnal INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS periode_tutup (
    bulan TEXT PRIMARY KEY,
    ditutup_pada TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS doc_sequences (
    prefix TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS jurnal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nomor TEXT UNIQUE NOT NULL,
    tanggal TEXT NOT NULL,
    periode TEXT NOT NULL,
    keterangan TEXT,
    ref_nomor TEXT,
    is_voided INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jurnal_baris (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jurnal_id INTEGER NOT NULL,
    akun_kode TEXT NOT NULL,
    debit INTEGER NOT NULL DEFAULT 0,
    kredit INTEGER NOT NULL DEFAULT 0,
    keterangan TEXT,
    FOREIGN KEY (jurnal_id) REFERENCES jurnal(id),
    FOREIGN KEY (akun_kode) REFERENCES akun(kode)
  );

  CREATE TABLE IF NOT EXISTS saldo_bulanan (
    periode TEXT NOT NULL,
    akun_kode TEXT NOT NULL,
    debit INTEGER NOT NULL DEFAULT 0,
    kredit INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (periode, akun_kode),
    FOREIGN KEY (akun_kode) REFERENCES akun(kode)
  );

  CREATE TABLE IF NOT EXISTS invoice (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nomor TEXT UNIQUE NOT NULL,
    customer TEXT NOT NULL,
    tanggal TEXT NOT NULL,
    jatuh_tempo TEXT NOT NULL,
    total_jasa INTEGER NOT NULL DEFAULT 0,
    total_talangan INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL,
    terbayar INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'belum bayar',
    jurnal_nomor TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS penerimaan (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nomor TEXT UNIQUE NOT NULL,
    tanggal TEXT NOT NULL,
    customer TEXT,
    invoice_nomor TEXT,
    jumlah INTEGER NOT NULL,
    ke_piutang INTEGER NOT NULL DEFAULT 0,
    ke_uang_muka INTEGER NOT NULL DEFAULT 0,
    ke_belum_dikenal INTEGER NOT NULL DEFAULT 0,
    jurnal_nomor TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mutasi_bank (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    row_key TEXT UNIQUE NOT NULL,
    tanggal TEXT NOT NULL,
    keterangan TEXT NOT NULL,
    cabang TEXT,
    jumlah INTEGER NOT NULL,
    tipe TEXT NOT NULL,
    saldo TEXT,
    penerimaan_nomor TEXT,
    created_at TEXT NOT NULL
  );
`);

// Seed daftar akun
const daftarAkun = [
  ['1000', 'ASET (akun induk)', 0],
  ['1102', 'Bank BCA', 1],
  ['1201', 'Piutang Usaha', 1],
  ['1202', 'Piutang Talangan', 1],
  ['2000', 'KEWAJIBAN (akun induk)', 0],
  ['2101', 'Hutang Usaha', 1],
  ['2103', 'Uang Muka Customer', 1],
  ['2105', 'Uang Masuk Belum Dikenal', 1],
  ['3101', 'Modal', 1],
  ['4101', 'Pendapatan Jasa', 1],
  ['5101', 'Biaya Pokok', 1],
];

const insertAkun = db.prepare(
  'INSERT OR IGNORE INTO akun (kode, nama, boleh_jurnal) VALUES (?, ?, ?)'
);
for (const [kode, nama, boleh] of daftarAkun) {
  insertAkun.run(kode, nama, boleh);
}

// Helper: Jalankan fungsi di dalam transaksi BEGIN IMMEDIATE agar bebas race condition
function runInTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (_) {}
    throw err;
  }
}

function getPeriode(tanggal) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
    throw new Error('Format tanggal harus YYYY-MM-DD');
  }
  return tanggal.slice(0, 7);
}

function isPeriodeTertutup(periode) {
  const row = db.prepare('SELECT 1 FROM periode_tutup WHERE bulan = ?').get(periode);
  return Boolean(row);
}

function nextDocNumber(type, tanggal) {
  let prefix;
  if (type === 'JV') {
    prefix = `JV/${tanggal.slice(0, 7)}`;
  } else if (type === 'INV') {
    prefix = `INV/${tanggal.slice(0, 4)}`;
  } else if (type === 'RCV') {
    prefix = `RCV/${tanggal.slice(0, 4)}`;
  } else {
    throw new Error('Tipe dokumen tidak dikenal');
  }

  db.prepare('INSERT OR IGNORE INTO doc_sequences (prefix, last_seq) VALUES (?, 0)').run(prefix);
  db.prepare('UPDATE doc_sequences SET last_seq = last_seq + 1 WHERE prefix = ?').run(prefix);
  const { last_seq } = db.prepare('SELECT last_seq FROM doc_sequences WHERE prefix = ?').get(prefix);
  return `${prefix}/${String(last_seq).padStart(4, '0')}`;
}

function simpanJurnalInternal({ tanggal, keterangan, ref_nomor = null, baris }) {
  if (!tanggal) throw new Error('Tanggal wajib diisi');
  const periode = getPeriode(tanggal);

  if (isPeriodeTertutup(periode)) {
    throw new Error(`Periode ${periode} sudah ditutup, tidak dapat menyimpan jurnal`);
  }

  if (!Array.isArray(baris) || baris.length < 2) {
    throw new Error('Satu jurnal minimal harus memiliki 2 baris');
  }

  let totalDebit = 0;
  let totalKredit = 0;

  const getAkun = db.prepare('SELECT kode, boleh_jurnal FROM akun WHERE kode = ?');

  for (let i = 0; i < baris.length; i++) {
    const b = baris[i];
    const akunKode = String(b.akun_kode || b.akun || '');
    const debit = b.debit ?? 0;
    const kredit = b.kredit ?? 0;

    if (!Number.isInteger(debit) || !Number.isInteger(kredit)) {
      throw new Error(`Baris ${i + 1}: nominal harus berupa rupiah bulat (integer)`);
    }
    if (debit < 0 || kredit < 0) {
      throw new Error(`Baris ${i + 1}: nominal tidak boleh minus`);
    }
    if ((debit > 0 && kredit > 0) || (debit === 0 && kredit === 0)) {
      throw new Error(`Baris ${i + 1}: harus diisi debit ATAU kredit saja (tidak boleh keduanya atau nol)`);
    }

    const akun = getAkun.get(akunKode);
    if (!akun) {
      throw new Error(`Baris ${i + 1}: kode akun ${akunKode} tidak ditemukan`);
    }
    if (akun.boleh_jurnal !== 1) {
      throw new Error(`Baris ${i + 1}: akun ${akunKode} adalah akun induk dan tidak boleh dipakai di jurnal`);
    }

    totalDebit += debit;
    totalKredit += kredit;
  }

  if (totalDebit === 0 || totalDebit !== totalKredit) {
    throw new Error(`Jurnal tidak seimbang: total debit (${totalDebit}) != total kredit (${totalKredit})`);
  }

  const nomor = nextDocNumber('JV', tanggal);
  const now = new Date().toISOString();

  const info = db
    .prepare(
      'INSERT INTO jurnal (nomor, tanggal, periode, keterangan, ref_nomor, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(nomor, tanggal, periode, keterangan || '', ref_nomor, now);

  const jurnalId = info.lastInsertRowid;
  const insertBaris = db.prepare(
    'INSERT INTO jurnal_baris (jurnal_id, akun_kode, debit, kredit, keterangan) VALUES (?, ?, ?, ?, ?)'
  );
  const upsertSaldo = db.prepare(`
    INSERT INTO saldo_bulanan (periode, akun_kode, debit, kredit)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(periode, akun_kode) DO UPDATE SET
      debit = debit + excluded.debit,
      kredit = kredit + excluded.kredit
  `);

  for (const b of baris) {
    const akunKode = String(b.akun_kode || b.akun);
    const debit = b.debit ?? 0;
    const kredit = b.kredit ?? 0;
    insertBaris.run(jurnalId, akunKode, debit, kredit, b.keterangan || null);
    upsertSaldo.run(periode, akunKode, debit, kredit);
  }

  return { id: jurnalId, nomor, tanggal, periode, total: totalDebit };
}

module.exports = {
  db,
  runInTransaction,
  getPeriode,
  isPeriodeTertutup,
  nextDocNumber,
  simpanJurnalInternal,
};
