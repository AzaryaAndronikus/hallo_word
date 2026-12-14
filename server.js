const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const {
  db,
  runInTransaction,
  getPeriode,
  nextDocNumber,
  simpanJurnalInternal,
} = require('./db');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(express.json());
app.use(express.static(path.join(__dirname)));

// Helper: parse CSV line dengan dukungan tanda kutip ganda (misal "9,000,000.00")
function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

// Helper: konversi DD/MM/YYYY -> YYYY-MM-DD
function parseTanggalIndo(str) {
  const parts = str.trim().split('/');
  if (parts.length !== 3) throw new Error(`Format tanggal mutasi tidak valid: ${str}`);
  const [dd, mm, yyyy] = parts;
  return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
}

// Helper: konversi "9,000,000.00" -> 9000000
function parseRupiahBulat(str) {
  const cleaned = String(str).replace(/,/g, '').trim();
  const num = Math.round(Number(cleaned));
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Nominal mutasi tidak valid: ${str}`);
  }
  return num;
}

// Helper: proses pembayaran ke invoice tertentu atau berdasarkan customer
function prosesPembayaranInternal({ tanggal, jumlah, invoice_nomor, customer, dariAkun = '1102' }) {
  if (!Number.isInteger(jumlah) || jumlah <= 0) {
    throw new Error('Jumlah pembayaran harus rupiah bulat lebih dari 0');
  }

  let kePiutang = 0;
  let keUangMuka = 0;
  let targetCustomer = customer || null;
  const jurnalBaris = [{ akun_kode: dariAkun, debit: jumlah, kredit: 0 }];

  if (invoice_nomor) {
    const inv = db.prepare('SELECT * FROM invoice WHERE nomor = ?').get(invoice_nomor);
    if (!inv) throw new Error(`Invoice ${invoice_nomor} tidak ditemukan`);
    if (inv.status === 'batal') throw new Error(`Invoice ${invoice_nomor} sudah dibatalkan`);
    if (inv.status === 'lunas') throw new Error(`Invoice ${invoice_nomor} sudah lunas`);

    const sisa = inv.total - inv.terbayar;
    if (jumlah > sisa) {
      throw new Error(
        `Pembayaran (${jumlah}) melebihi sisa tagihan invoice ${invoice_nomor} (${sisa})`
      );
    }

    const terbayarBaru = inv.terbayar + jumlah;
    const statusBaru = terbayarBaru === inv.total ? 'lunas' : 'bayar sebagian';
    db.prepare('UPDATE invoice SET terbayar = ?, status = ? WHERE id = ?').run(
      terbayarBaru,
      statusBaru,
      inv.id
    );

    kePiutang = jumlah;
    targetCustomer = inv.customer;
    jurnalBaris.push({
      akun_kode: '1201',
      debit: 0,
      kredit: jumlah,
      keterangan: `Pembayaran ${invoice_nomor}`,
    });
  } else if (customer) {
    const openInvoices = db
      .prepare(
        `SELECT * FROM invoice
         WHERE customer = ? AND status IN ('belum bayar', 'bayar sebagian')
         ORDER BY jatuh_tempo ASC, id ASC`
      )
      .all(customer);

    let sisaDana = jumlah;
    for (const inv of openInvoices) {
      if (sisaDana <= 0) break;
      const sisaTagihan = inv.total - inv.terbayar;
      const bayar = Math.min(sisaDana, sisaTagihan);

      const terbayarBaru = inv.terbayar + bayar;
      const statusBaru = terbayarBaru === inv.total ? 'lunas' : 'bayar sebagian';
      db.prepare('UPDATE invoice SET terbayar = ?, status = ? WHERE id = ?').run(
        terbayarBaru,
        statusBaru,
        inv.id
      );

      kePiutang += bayar;
      sisaDana -= bayar;
      jurnalBaris.push({
        akun_kode: '1201',
        debit: 0,
        kredit: bayar,
        keterangan: `Pembayaran ${inv.nomor}`,
      });
    }

    if (sisaDana > 0) {
      keUangMuka = sisaDana;
      jurnalBaris.push({
        akun_kode: '2103',
        debit: 0,
        kredit: sisaDana,
        keterangan: `Uang muka ${customer}`,
      });
    }
  } else {
    throw new Error('Harus menyertakan invoice_nomor atau customer');
  }

  const rcvNomor = nextDocNumber('RCV', tanggal);
  const ket = invoice_nomor
    ? `Penerimaan ${rcvNomor} untuk ${invoice_nomor}`
    : `Penerimaan ${rcvNomor} dari ${targetCustomer}`;

  const jv = simpanJurnalInternal({
    tanggal,
    keterangan: ket,
    ref_nomor: rcvNomor,
    baris: jurnalBaris,
  });

  db.prepare(
    `INSERT INTO penerimaan (nomor, tanggal, customer, invoice_nomor, jumlah, ke_piutang, ke_uang_muka, ke_belum_dikenal, jurnal_nomor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).run(
    rcvNomor,
    tanggal,
    targetCustomer,
    invoice_nomor || null,
    jumlah,
    kePiutang,
    keUangMuka,
    jv.nomor,
    new Date().toISOString()
  );

  return {
    nomor: rcvNomor,
    jurnal_nomor: jv.nomor,
    jumlah,
    ke_piutang: kePiutang,
    ke_uang_muka: keUangMuka,
  };
}

// ==========================================
// ENDPOINTS API
// ==========================================

// A1. Simpan jurnal manual
app.post('/api/jurnal', (req, res) => {
  try {
    const result = runInTransaction(() => simpanJurnalInternal(req.body));
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Daftar jurnal satu bulan
app.get('/api/jurnal', (req, res) => {
  try {
    const { periode } = req.query;
    if (!periode) {
      return res.status(400).json({ ok: false, error: 'Parameter query periode wajib diisi (contoh: 2026-12)' });
    }
    const rows = db
      .prepare('SELECT * FROM jurnal WHERE periode = ? ORDER BY id ASC')
      .all(periode);
    const getBaris = db.prepare('SELECT * FROM jurnal_baris WHERE jurnal_id = ? ORDER BY id ASC');
    const data = rows.map((r) => ({ ...r, baris: getBaris.all(r.id) }));
    res.json({ ok: true, periode, data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// A2. Buat invoice
app.post('/api/invoice', (req, res) => {
  try {
    const result = runInTransaction(() => {
      const { customer, tanggal, jatuh_tempo, items } = req.body;
      if (!customer || !tanggal || !jatuh_tempo) {
        throw new Error('customer, tanggal, dan jatuh_tempo wajib diisi');
      }
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('items invoice tidak boleh kosong');
      }

      let totalJasa = 0;
      let totalTalangan = 0;
      for (const item of items) {
        const jml = item.jumlah;
        if (!Number.isInteger(jml) || jml <= 0) {
          throw new Error('Jumlah setiap item invoice harus rupiah bulat > 0');
        }
        if (item.tipe === 'JASA') totalJasa += jml;
        else if (item.tipe === 'TALANGAN') totalTalangan += jml;
        else throw new Error(`Tipe item tidak valid: ${item.tipe} (harus JASA atau TALANGAN)`);
      }

      const total = totalJasa + totalTalangan;
      const invNomor = nextDocNumber('INV', tanggal);

      const baris = [{ akun_kode: '1201', debit: total, kredit: 0, keterangan: `Tagihan ${invNomor}` }];
      if (totalJasa > 0) {
        baris.push({ akun_kode: '4101', debit: 0, kredit: totalJasa, keterangan: `Pendapatan Jasa ${invNomor}` });
      }
      if (totalTalangan > 0) {
        baris.push({ akun_kode: '1202', debit: 0, kredit: totalTalangan, keterangan: `Talangan ${invNomor}` });
      }

      const jv = simpanJurnalInternal({
        tanggal,
        keterangan: `Invoice ${invNomor} - ${customer}`,
        ref_nomor: invNomor,
        baris,
      });

      db.prepare(
        `INSERT INTO invoice (nomor, customer, tanggal, jatuh_tempo, total_jasa, total_talangan, total, terbayar, status, jurnal_nomor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'belum bayar', ?, ?)`
      ).run(
        invNomor,
        customer,
        tanggal,
        jatuh_tempo,
        totalJasa,
        totalTalangan,
        total,
        jv.nomor,
        new Date().toISOString()
      );

      return { nomor: invNomor, jurnal_nomor: jv.nomor, total, total_jasa: totalJasa, total_talangan: totalTalangan };
    });
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A2. Catat uang masuk & alokasi ke invoice
app.post('/api/penerimaan', (req, res) => {
  try {
    const result = runInTransaction(() => prosesPembayaranInternal(req.body));
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A4/A2. Reklasifikasi uang masuk belum dikenal (2105) ke customer (1201 / 2103)
app.post('/api/penerimaan/reklasifikasi', (req, res) => {
  try {
    const result = runInTransaction(() =>
      prosesPembayaranInternal({ ...req.body, dariAkun: '2105' })
    );
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A3. Bagi tagihan vendor ke beberapa DO berdasarkan bobot
app.post('/api/biaya-vendor', (req, res) => {
  try {
    const result = runInTransaction(() => {
      const { tanggal, vendor, total, alokasi } = req.body;
      if (!tanggal) throw new Error('tanggal wajib diisi');
      if (!Number.isInteger(total) || total <= 0) {
        throw new Error('total tagihan harus rupiah bulat > 0');
      }
      if (!Array.isArray(alokasi) || alokasi.length === 0) {
        throw new Error('alokasi DO tidak boleh kosong');
      }

      let totalBobot = 0;
      for (const a of alokasi) {
        if (!a.do_nomor) throw new Error('do_nomor wajib diisi pada setiap alokasi');
        if (!Number.isInteger(a.bobot) || a.bobot <= 0) {
          throw new Error('bobot harus berupa angka bulat > 0');
        }
        totalBobot += a.bobot;
      }

      const hasil = alokasi.map((a) => ({
        do_nomor: a.do_nomor,
        bobot: a.bobot,
        jumlah: Math.floor((total * a.bobot) / totalBobot),
      }));

      const sumAwal = hasil.reduce((acc, h) => acc + h.jumlah, 0);
      const sisa = total - sumAwal;
      hasil[0].jumlah += sisa; // Sisa pembulatan diberikan ke DO urutan pertama

      const baris = hasil.map((h) => ({
        akun_kode: '5101',
        debit: h.jumlah,
        kredit: 0,
        keterangan: `Biaya vendor ${vendor || ''} - ${h.do_nomor}`.trim(),
      }));
      baris.push({
        akun_kode: '2101',
        debit: 0,
        kredit: total,
        keterangan: `Hutang vendor ${vendor || ''}`.trim(),
      });

      const jv = simpanJurnalInternal({
        tanggal,
        keterangan: `Tagihan vendor ${vendor || ''}`.trim(),
        baris,
      });

      return { jurnal_nomor: jv.nomor, total, alokasi: hasil };
    });
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A4. Upload file CSV mutasi bank BCA
app.post('/api/mutasi/upload', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'File CSV tidak ditemukan (field: file)' });
    }
    const content = req.file.buffer.toString('utf8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      return res.status(400).json({ ok: false, error: 'File CSV kosong atau tidak memiliki data' });
    }

    const result = runInTransaction(() => {
      const occurrenceMap = new Map();
      let diproses = 0;
      let dilewatiDuplikat = 0;
      let dilewatiDebit = 0;
      const detail = [];

      // Lewati header baris pertama
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        if (cols.length < 6) continue;

        const [tglRaw, keterangan, cabang, jumlahRaw, tipe, saldo] = cols;
        if (tipe.toUpperCase() !== 'CR') {
          dilewatiDebit++;
          continue;
        }

        // Hitung kemunculan baris yang identik dalam 1 file agar 2 transfer yang persis sama tetap tercatat
        const baseSignature = `${tglRaw}|${keterangan}|${cabang}|${jumlahRaw}|${tipe}|${saldo}`;
        const occ = (occurrenceMap.get(baseSignature) || 0) + 1;
        occurrenceMap.set(baseSignature, occ);

        const rowKey = crypto
          .createHash('sha256')
          .update(`${baseSignature}|#${occ}`)
          .digest('hex');

        const existing = db.prepare('SELECT 1 FROM mutasi_bank WHERE row_key = ?').get(rowKey);
        if (existing) {
          dilewatiDuplikat++;
          continue;
        }

        const tanggal = parseTanggalIndo(tglRaw);
        const jumlah = parseRupiahBulat(jumlahRaw);
        const invMatch = keterangan.match(/INV\/\d{4}\/\d{4}/i);
        let penerimaanNomor = null;

        if (invMatch) {
          const invNomor = invMatch[0].toUpperCase();
          const inv = db.prepare('SELECT * FROM invoice WHERE nomor = ?').get(invNomor);

          if (inv && inv.status !== 'batal') {
            const sisa = inv.total - inv.terbayar;
            const bayar = Math.min(jumlah, sisa);
            const lebih = jumlah - bayar;

            const baris = [{ akun_kode: '1102', debit: jumlah, kredit: 0 }];
            if (bayar > 0) {
              const terbayarBaru = inv.terbayar + bayar;
              const statusBaru = terbayarBaru === inv.total ? 'lunas' : 'bayar sebagian';
              db.prepare('UPDATE invoice SET terbayar = ?, status = ? WHERE id = ?').run(
                terbayarBaru,
                statusBaru,
                inv.id
              );
              baris.push({ akun_kode: '1201', debit: 0, kredit: bayar, keterangan: `Mutasi ${invNomor}` });
            }
            if (lebih > 0) {
              baris.push({ akun_kode: '2103', debit: 0, kredit: lebih, keterangan: `Kelebihan bayar ${inv.customer}` });
            }

            penerimaanNomor = nextDocNumber('RCV', tanggal);
            const jv = simpanJurnalInternal({
              tanggal,
              keterangan: `Mutasi Bank ${penerimaanNomor} - ${keterangan}`,
              ref_nomor: penerimaanNomor,
              baris,
            });

            db.prepare(
              `INSERT INTO penerimaan (nomor, tanggal, customer, invoice_nomor, jumlah, ke_piutang, ke_uang_muka, ke_belum_dikenal, jurnal_nomor, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
            ).run(
              penerimaanNomor,
              tanggal,
              inv.customer,
              invNomor,
              jumlah,
              bayar,
              lebih,
              jv.nomor,
              new Date().toISOString()
            );
          } else {
            // Invoice tidak ditemukan atau batal -> masukkan ke 2105
            penerimaanNomor = nextDocNumber('RCV', tanggal);
            const jv = simpanJurnalInternal({
              tanggal,
              keterangan: `Mutasi Bank Belum Dikenal ${penerimaanNomor} - ${keterangan}`,
              ref_nomor: penerimaanNomor,
              baris: [
                { akun_kode: '1102', debit: jumlah, kredit: 0 },
                { akun_kode: '2105', debit: 0, kredit: jumlah, keterangan },
              ],
            });
            db.prepare(
              `INSERT INTO penerimaan (nomor, tanggal, customer, invoice_nomor, jumlah, ke_piutang, ke_uang_muka, ke_belum_dikenal, jurnal_nomor, created_at)
               VALUES (?, ?, NULL, NULL, ?, 0, 0, ?, ?, ?)`
            ).run(penerimaanNomor, tanggal, jumlah, jumlah, jv.nomor, new Date().toISOString());
          }
        } else {
          // Tidak ada nomor invoice -> masukkan ke 2105
          penerimaanNomor = nextDocNumber('RCV', tanggal);
          const jv = simpanJurnalInternal({
            tanggal,
            keterangan: `Mutasi Bank Belum Dikenal ${penerimaanNomor} - ${keterangan}`,
            ref_nomor: penerimaanNomor,
            baris: [
              { akun_kode: '1102', debit: jumlah, kredit: 0 },
              { akun_kode: '2105', debit: 0, kredit: jumlah, keterangan },
            ],
          });
          db.prepare(
            `INSERT INTO penerimaan (nomor, tanggal, customer, invoice_nomor, jumlah, ke_piutang, ke_uang_muka, ke_belum_dikenal, jurnal_nomor, created_at)
             VALUES (?, ?, NULL, NULL, ?, 0, 0, ?, ?, ?)`
          ).run(penerimaanNomor, tanggal, jumlah, jumlah, jv.nomor, new Date().toISOString());
        }

        db.prepare(
          `INSERT INTO mutasi_bank (row_key, tanggal, keterangan, cabang, jumlah, tipe, saldo, penerimaan_nomor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(rowKey, tanggal, keterangan, cabang, jumlah, tipe, saldo, penerimaanNomor, new Date().toISOString());

        diproses++;
        detail.push({ tanggal, keterangan, jumlah, penerimaan_nomor: penerimaanNomor });
      }

      return { diproses, dilewati_duplikat: dilewatiDuplikat, dilewati_debit: dilewatiDebit, detail };
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A5. Batalkan dokumen (jurnal / invoice / penerimaan) dengan jurnal kebalikannya
app.post('/api/void', (req, res) => {
  try {
    const result = runInTransaction(() => {
      const { nomor, tanggal } = req.body;
      if (!nomor) throw new Error('nomor dokumen wajib diisi');

      let targetJurnal = null;

      if (nomor.startsWith('INV/')) {
        const inv = db.prepare('SELECT * FROM invoice WHERE nomor = ?').get(nomor);
        if (!inv) throw new Error(`Invoice ${nomor} tidak ditemukan`);
        if (inv.status === 'batal') throw new Error(`Invoice ${nomor} sudah dibatalkan`);
        if (inv.terbayar > 0) {
          throw new Error(`Invoice ${nomor} tidak boleh dibatalkan karena sudah ada pembayaran`);
        }
        db.prepare("UPDATE invoice SET status = 'batal' WHERE id = ?").run(inv.id);
        targetJurnal = db.prepare('SELECT * FROM jurnal WHERE nomor = ?').get(inv.jurnal_nomor);
      } else if (nomor.startsWith('RCV/')) {
        const rcv = db.prepare('SELECT * FROM penerimaan WHERE nomor = ?').get(nomor);
        if (!rcv) throw new Error(`Penerimaan ${nomor} tidak ditemukan`);
        targetJurnal = db.prepare('SELECT * FROM jurnal WHERE nomor = ?').get(rcv.jurnal_nomor);
      } else {
        targetJurnal = db.prepare('SELECT * FROM jurnal WHERE nomor = ?').get(nomor);
      }

      if (!targetJurnal) throw new Error(`Dokumen ${nomor} tidak ditemukan`);
      if (targetJurnal.is_voided === 1) {
        throw new Error(`Dokumen ${nomor} sudah pernah dibatalkan`);
      }

      const barisLama = db
        .prepare('SELECT * FROM jurnal_baris WHERE jurnal_id = ?')
        .all(targetJurnal.id);

      const barisBalik = barisLama.map((b) => ({
        akun_kode: b.akun_kode,
        debit: b.kredit,
        kredit: b.debit,
        keterangan: `Void ${nomor}`,
      }));

      const tglVoid = tanggal || targetJurnal.tanggal;
      const jvBalik = simpanJurnalInternal({
        tanggal: tglVoid,
        keterangan: `Pembatalan dokumen ${nomor}`,
        ref_nomor: nomor,
        baris: barisBalik,
      });

      db.prepare('UPDATE jurnal SET is_voided = 1 WHERE id = ?').run(targetJurnal.id);

      return { dibatalkan: nomor, jurnal_pembalik: jvBalik.nomor };
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A5. Tutup buku satu bulan
app.post('/api/periode/:bulan/tutup', (req, res) => {
  try {
    const { bulan } = req.params;
    if (!/^\d{4}-\d{2}$/.test(bulan)) {
      return res.status(400).json({ ok: false, error: 'Format bulan harus YYYY-MM' });
    }
    const result = runInTransaction(() => {
      const existing = db.prepare('SELECT 1 FROM periode_tutup WHERE bulan = ?').get(bulan);
      if (existing) {
        throw new Error(`Periode ${bulan} sudah ditutup sebelumnya`);
      }
      const now = new Date().toISOString();
      db.prepare('INSERT INTO periode_tutup (bulan, ditutup_pada) VALUES (?, ?)').run(bulan, now);
      return { bulan, ditutup_pada: now };
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// A6. Neraca saldo satu bulan
app.get('/api/neraca-saldo/:bulan', (req, res) => {
  try {
    const { bulan } = req.params;
    const rows = db
      .prepare(
        `SELECT a.kode, a.nama, a.boleh_jurnal,
                COALESCE(s.debit, 0) AS debit,
                COALESCE(s.kredit, 0) AS kredit,
                COALESCE(s.debit, 0) - COALESCE(s.kredit, 0) AS saldo
         FROM akun a
         LEFT JOIN saldo_bulanan s ON s.akun_kode = a.kode AND s.periode = ?
         ORDER BY a.kode ASC`
      )
      .all(bulan);
    res.json({ ok: true, bulan, data: rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// A6. Rekonsiliasi tabel saldo_bulanan vs jumlah baris jurnal
app.get('/api/rekonsiliasi/:bulan', (req, res) => {
  try {
    const { bulan } = req.params;
    const rows = db
      .prepare(
        `SELECT a.kode, a.nama,
                COALESCE(s.debit, 0) AS saldo_debit,
                COALESCE(s.kredit, 0) AS saldo_kredit,
                COALESCE(j.sum_debit, 0) AS jurnal_debit,
                COALESCE(j.sum_kredit, 0) AS jurnal_kredit
         FROM akun a
         LEFT JOIN saldo_bulanan s ON s.akun_kode = a.kode AND s.periode = ?
         LEFT JOIN (
           SELECT jb.akun_kode, SUM(jb.debit) AS sum_debit, SUM(jb.kredit) AS sum_kredit
           FROM jurnal_baris jb
           JOIN jurnal j ON j.id = jb.jurnal_id
           WHERE j.periode = ?
           GROUP BY jb.akun_kode
         ) j ON j.akun_kode = a.kode
         WHERE a.boleh_jurnal = 1
         ORDER BY a.kode ASC`
      )
      .all(bulan, bulan);

    const tidakCocok = rows.filter(
      (r) => r.saldo_debit !== r.jurnal_debit || r.saldo_kredit !== r.jurnal_kredit
    );

    res.json({
      ok: true,
      bulan,
      cocok: tidakCocok.length === 0,
      tidak_cocok: tidakCocok,
      detail: rows,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Endpoint tambahan untuk UI
app.get('/api/akun', (req, res) => {
  res.json({ ok: true, data: db.prepare('SELECT * FROM akun ORDER BY kode ASC').all() });
});

app.get('/api/invoice', (req, res) => {
  res.json({ ok: true, data: db.prepare('SELECT * FROM invoice ORDER BY id DESC').all() });
});

app.get('/api/periode', (req, res) => {
  res.json({ ok: true, data: db.prepare('SELECT * FROM periode_tutup ORDER BY bulan DESC').all() });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server berjalan di http://localhost:${PORT}`);
});
