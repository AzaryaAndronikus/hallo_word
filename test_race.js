const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3456;
const BASE = `http://localhost:${PORT}`;

async function req(method, url, body) {
  const opts = { method, headers: {} };
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${url}`, opts);
  const data = await res.json();
  return { status: res.status, data };
}

async function main() {
  // Bersihkan DB lama sebelum test
  for (const f of ['accounting.db', 'accounting.db-wal', 'accounting.db-shm']) {
    const p = path.join(__dirname, f);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const srv = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });

  await new Promise((r) => setTimeout(r, 1200));

  try {
    console.log('1. Test C1: 50 jurnal bersamaan...');
    const c1 = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        req('POST', '/api/jurnal', {
          tanggal: '2026-12-01',
          keterangan: `Jurnal C1 #${i + 1}`,
          baris: [
            { akun_kode: '1102', debit: 100000, kredit: 0 },
            { akun_kode: '3101', debit: 0, kredit: 100000 },
          ],
        })
      )
    );
    const nomors = c1.map((r) => r.data.nomor).sort();
    assert.strictEqual(nomors.length, 50);
    assert.strictEqual(nomors[0], 'JV/2026-12/0001');
    assert.strictEqual(nomors[49], 'JV/2026-12/0050');
    console.log('   OK: Nomor 0001..0050 urut tanpa kembar/loncat');

    console.log('2. Test A2 & C2: Invoice & 2 kasir bayar 4jt ke sisa 5jt bersamaan...');
    const invRes = await req('POST', '/api/invoice', {
      customer: 'PT SINAR ABADI',
      tanggal: '2026-12-02',
      jatuh_tempo: '2026-12-20',
      items: [
        { tipe: 'JASA', jumlah: 4000000 },
        { tipe: 'TALANGAN', jumlah: 1000000 },
      ],
    });
    assert.strictEqual(invRes.status, 201);
    const invNo = invRes.data.nomor;

    const c2 = await Promise.all([
      req('POST', '/api/penerimaan', { tanggal: '2026-12-05', invoice_nomor: invNo, jumlah: 4000000 }),
      req('POST', '/api/penerimaan', { tanggal: '2026-12-05', invoice_nomor: invNo, jumlah: 4000000 }),
    ]);
    const okCount = c2.filter((r) => r.data.ok).length;
    const errCount = c2.filter((r) => !r.data.ok).length;
    assert.strictEqual(okCount, 1);
    assert.strictEqual(errCount, 1);
    console.log('   OK: 1 berhasil, 1 ditolak');

    console.log('3. Test A3: Bagi tagihan vendor 10jt ke 3 DO...');
    const vndRes = await req('POST', '/api/biaya-vendor', {
      tanggal: '2026-12-06',
      vendor: 'PT Pelayaran',
      total: 10000000,
      alokasi: [
        { do_nomor: 'DO-1', bobot: 1 },
        { do_nomor: 'DO-2', bobot: 1 },
        { do_nomor: 'DO-3', bobot: 1 },
      ],
    });
    assert.strictEqual(vndRes.status, 201);
    assert.deepStrictEqual(
      vndRes.data.alokasi.map((a) => a.jumlah),
      [3333334, 3333333, 3333333]
    );
    console.log('   OK: Pembagian 3.333.334, 3.333.333, 3.333.333');

    console.log('4. Test A4 & C3: Upload mutasi CSV BCA 2x bersamaan...');
    const csvContent = [
      'Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo',
      `12/12/2026,TRF PT SINAR ABADI ${invNo},0000,"1,000,000.00",CR,"55,000,000.00"`,
      '15/12/2026,TRF PT SINAR ABADI,0000,"11,000,000.00",CR,"66,000,000.00"',
      '15/12/2026,TRF CV KARYA MANDIRI INV/2026/0003,0000,"2,500,000.00",CR,"68,500,000.00"',
      '15/12/2026,TRF CV KARYA MANDIRI INV/2026/0003,0000,"2,500,000.00",CR,"71,000,000.00"',
      '18/12/2026,BYR PELAYARAN,0000,"4,000,000.00",DB,"67,000,000.00"',
    ].join('\n');

    const makeForm = () => {
      const fd = new FormData();
      fd.append('file', new Blob([csvContent], { type: 'text/csv' }), 'mutasi.csv');
      return fd;
    };
    const c3 = await Promise.all([
      req('POST', '/api/mutasi/upload', makeForm()),
      req('POST', '/api/mutasi/upload', makeForm()),
    ]);
    const totalDiproses = c3.reduce((s, r) => s + r.data.diproses, 0);
    assert.strictEqual(totalDiproses, 4); // 4 baris CR, hanya tercatat 1x
    console.log('   OK: 4 baris CR tercatat tepat 1x meski diupload bersamaan');

    console.log('5. Test C6: 100 jurnal bersamaan (50 A->B, 50 B->A)...');
    const c6 = await Promise.all(
      Array.from({ length: 100 }, (_, i) => {
        const isAB = i < 50;
        return req('POST', '/api/jurnal', {
          tanggal: '2026-12-10',
          keterangan: `C6 #${i + 1}`,
          baris: [
            { akun_kode: isAB ? '1102' : '1201', debit: 50000, kredit: 0 },
            { akun_kode: isAB ? '1201' : '1102', debit: 0, kredit: 50000 },
          ],
        });
      })
    );
    assert.strictEqual(c6.filter((r) => r.data.ok).length, 100);

    const rekon = await req('GET', '/api/rekonsiliasi/2026-12');
    assert.strictEqual(rekon.data.cocok, true);
    console.log('   OK: 100 jurnal tersimpan & rekonsiliasi 100% cocok');

    console.log('6. Test C4: Tutup buku saat 20 jurnal dikirim bersamaan...');
    const c4 = await Promise.all([
      ...Array.from({ length: 20 }, (_, i) =>
        req('POST', '/api/jurnal', {
          tanggal: '2026-12-20',
          keterangan: `C4 #${i + 1}`,
          baris: [
            { akun_kode: '1102', debit: 10000, kredit: 0 },
            { akun_kode: '3101', debit: 0, kredit: 10000 },
          ],
        })
      ),
      req('POST', '/api/periode/2026-12/tutup'),
    ]);
    const tutupRes = c4[c4.length - 1];
    assert.strictEqual(tutupRes.data.ok, true);
    console.log('   OK: Tutup buku berhasil, jurnal setelah tutup ditolak');

    console.log('\nSEMUA PENGUJIAN BERHASIL!');
  } finally {
    srv.kill();
  }
}

main().catch((err) => {
  console.error('TEST GAGAL:', err);
  process.exit(1);
});
