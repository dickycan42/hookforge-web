'use strict';
/* Privacy + Terms content, ID/EN. Written to match what the service actually does. */
const UPDATED = '10 December 2026';
const UPDATED_ID = '10 Desember 2026';

const PRIVACY = {
  id: {
    title: 'Kebijakan Privasi',
    intro: `Terakhir diperbarui: ${UPDATED_ID}. HookForge (hookforge.cv) adalah layanan yang mengubah video panjang menjadi klip vertikal pendek. Halaman ini menjelaskan data apa yang kami simpan dan kenapa — apa adanya, tanpa bahasa berbelit.`,
    sections: [
      ['Data yang kami simpan', [
        'Email dan nama yang kamu pakai saat daftar, serta kata sandi dalam bentuk hash (kami tidak bisa melihat kata sandi aslimu).',
        'Video yang kamu upload atau impor, klip hasil proses, judul proyek, dan transkripnya.',
        'Catatan pemakaian kuota (berapa menit yang terpakai dan kapan).',
        'Cookie sesi untuk menjaga kamu tetap masuk. Kami tidak memakai cookie iklan atau pelacak pihak ketiga.']],
      ['Bagaimana video kamu diproses', [
        'Video diproses di sandbox sementara (Daytona): file dikirim ke sandbox, dipotong dan diberi caption di sana, lalu sandbox dihapus setelah proses selesai atau gagal.',
        'Transkrip video dinilai oleh model AI Google Gemini untuk memilih momen terbaik dan memberi Skor Hook beserta alasannya. Yang dikirim ke Gemini adalah teks transkrip, bukan file videomu.',
        'Video sumber dan klip hasil disimpan di database kami (Neon) selama akunmu aktif, supaya kamu bisa mengunduhnya kapan saja.']],
      ['Yang tidak kami lakukan', [
        'Kami tidak menjual data kamu ke siapa pun.',
        'Kami tidak memakai video kamu untuk iklan atau menampilkannya ke pengguna lain.',
        'Selama masa peluncuran layanan ini gratis dan tidak ada data pembayaran yang kami minta atau simpan.']],
      ['Hak kamu', [
        'Kamu bisa menghapus akunmu kapan saja dari halaman Akun. Penghapusan itu menghapus proyek, klip, video, dan data akunmu secara permanen.',
        'Untuk pertanyaan atau permintaan soal data, email ke dickycan42@gmail.com.']],
      ['Perubahan', [
        'Kalau kebijakan ini berubah, tanggal di atas ikut berubah. Perubahan besar akan kami umumkan di situs ini.']],
    ],
  },
  en: {
    title: 'Privacy Policy',
    intro: `Last updated: ${UPDATED}. HookForge (hookforge.cv) turns long videos into short vertical clips. This page explains what data we store and why — plainly, without legal fog.`,
    sections: [
      ['Data we store', [
        'The email and name you sign up with, and your password as a hash (we cannot see your actual password).',
        'Videos you upload or import, the clips produced, project titles, and their transcripts.',
        'Quota usage records (how many minutes were used and when).',
        'A session cookie to keep you logged in. We use no advertising cookies or third-party trackers.']],
      ['How your video is processed', [
        'Your video is processed in a temporary sandbox (Daytona): the file is sent to the sandbox, cut and captioned there, and the sandbox is deleted when processing finishes or fails.',
        'The transcript is scored by Google\'s Gemini AI model to pick the best moments and assign each clip a Hook Score with a written reason. What goes to Gemini is transcript text, not your video file.',
        'Source videos and finished clips are stored in our database (Neon) while your account is active, so you can download them anytime.']],
      ['What we do not do', [
        'We do not sell your data to anyone.',
        'We do not use your videos for advertising or show them to other users.',
        'During the launch period the service is free and we neither ask for nor store any payment data.']],
      ['Your rights', [
        'You can delete your account anytime from the Account page. Deletion permanently removes your projects, clips, videos, and account data.',
        'For questions or data requests, email dickycan42@gmail.com.']],
      ['Changes', [
        'If this policy changes, the date above changes with it. Major changes will be announced on this site.']],
    ],
  },
};

const TERMS = {
  id: {
    title: 'Ketentuan Layanan',
    intro: `Terakhir diperbarui: ${UPDATED_ID}. Dengan memakai HookForge (hookforge.cv) kamu menyetujui ketentuan sederhana di bawah ini.`,
    sections: [
      ['Layanan gratis masa peluncuran', [
        'Selama masa peluncuran HookForge gratis, dengan kuota ±120 menit video per bulan per akun. Tidak ada kartu kredit, tidak ada tagihan, tidak ada checkout.',
        'Kuota dihitung dari durasi video yang kamu masukkan. Proses yang gagal mengembalikan kuota penuh.',
        'Paket berbayar mungkin dibuka nanti setelah masa peluncuran. Kalau itu terjadi, kami umumkan dulu di situs ini — akun gratis tidak akan tiba-tiba ditagih.']],
      ['Konten kamu', [
        'Hanya upload atau impor video yang kamu miliki atau punya izin untuk menggunakannya. Kamu bertanggung jawab atas hak cipta konten yang kamu masukkan.',
        'Video dan klip hasil tetap milikmu. Kami hanya memprosesnya untuk menjalankan layanan untukmu.',
        'Jangan memakai layanan ini untuk konten ilegal, atau untuk membanjiri sistem (spam/abuse). Akun yang menyalahgunakan layanan bisa kami hentikan.']],
      ['Ketersediaan', [
        'Ini layanan masa peluncuran: kami berusaha membuatnya cepat dan andal, tapi tidak menjanjikan layanan tanpa gangguan. Proses yang terlalu lama otomatis dihentikan dan kuotamu kembali penuh.',
        'Skor Hook adalah penilaian AI untuk membantu memilih momen — bukan jaminan video akan viral.']],
      ['Akun', [
        'Jaga kata sandimu. Kamu bisa menghapus akun beserta seluruh datamu kapan saja dari halaman Akun.',
        'Pertanyaan soal ketentuan ini: dickycan42@gmail.com.']],
    ],
  },
  en: {
    title: 'Terms of Service',
    intro: `Last updated: ${UPDATED}. By using HookForge (hookforge.cv) you agree to the simple terms below.`,
    sections: [
      ['Free during launch', [
        'During the launch period HookForge is free, with a quota of ±120 video minutes per month per account. No credit card, no charges, no checkout.',
        'Quota is counted from the duration of the video you put in. A failed job refunds the full quota.',
        'Paid plans may open later, after the launch period. If that happens we will announce it on this site first — free accounts will never be charged out of the blue.']],
      ['Your content', [
        'Only upload or import videos you own or have permission to use. You are responsible for the copyright of content you put in.',
        'Your videos and clips remain yours. We only process them to run the service for you.',
        'Do not use this service for illegal content, or to flood the system (spam/abuse). Accounts that abuse the service may be stopped.']],
      ['Availability', [
        'This is a launch-period service: we work to keep it fast and reliable, but we do not promise uninterrupted service. Jobs that run too long are stopped automatically and your quota is refunded in full.',
        'The Hook Score is an AI assessment to help you pick moments — not a guarantee that a video will go viral.']],
      ['Account', [
        'Keep your password safe. You can delete your account and all your data anytime from the Account page.',
        'Questions about these terms: dickycan42@gmail.com.']],
    ],
  },
};

function legalPageBody(lang, doc) {
  const d = doc[lang] || doc.en;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sections = d.sections.map(([h, items]) =>
    `<h2>${esc(h)}</h2>` + items.map((p) => `<p>${esc(p)}</p>`).join('')).join('');
  return `<section class="band narrow legal"><h1>${esc(d.title)}</h1><p class="sub">${esc(d.intro)}</p>${sections}</section>`;
}

module.exports = { PRIVACY, TERMS, legalPageBody };
