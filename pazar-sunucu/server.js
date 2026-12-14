// Layerly Pazar Alanı sunucusu. Bağımlılık yok: Node 22+ (node:http, node:sqlite, node:crypto).
// Ortam: PORT (varsayılan 8787), VERI_DIZIN (varsayılan ./veri), IZINLI_KOKEN (CORS, virgülle).
"use strict";
const http = require("node:http"), crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const PORT = +process.env.PORT || 8787;
const DIZIN = process.env.VERI_DIZIN || path.join(__dirname, "veri");
const FOTO = path.join(DIZIN, "foto");
const KOKEN = (process.env.IZINLI_KOKEN || "https://appassets.androidplatform.net,https://layerly.artststudio.com,https://layerly.com,https://www.layerly.com").split(",").map(s => s.trim()).filter(Boolean);
/* İleride işe bağlanınca kullanılabilecek iç ayar; şu an 0 ve hiçbir yerde gösterilmez. */
const KOMISYON_ORANI = 0;
const GUN = 86400000, TALEP_OMUR = 30 * GUN, OTURUM_OMUR = 180 * GUN;
const SEHIRLER_MAX = 40, MALZEME = ["PLA", "PETG", "ABS", "TPU", "Reçine", "Fark etmez"];
fs.mkdirSync(FOTO, { recursive: true });

const db = new DatabaseSync(path.join(DIZIN, "pazar.db"));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS kullanici(id INTEGER PRIMARY KEY, eposta TEXT UNIQUE NOT NULL, ad TEXT NOT NULL, sehir TEXT NOT NULL,
  tur TEXT NOT NULL CHECK(tur IN('musteri','uretici','yonetici')), durum TEXT NOT NULL CHECK(durum IN('aktif','bekliyor','engelli')),
  tuz TEXT NOT NULL, ozet TEXT NOT NULL, olustu INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oturum(belirtec TEXT PRIMARY KEY, kullanici_id INTEGER NOT NULL REFERENCES kullanici(id) ON DELETE CASCADE, olustu INTEGER NOT NULL, son INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS talep(id INTEGER PRIMARY KEY, musteri_id INTEGER NOT NULL REFERENCES kullanici(id) ON DELETE CASCADE, baslik TEXT NOT NULL, aciklama TEXT NOT NULL,
  olcu TEXT NOT NULL DEFAULT '', adet INTEGER NOT NULL DEFAULT 1, malzeme TEXT NOT NULL, sehir TEXT NOT NULL, foto TEXT NOT NULL DEFAULT '',
  durum TEXT NOT NULL CHECK(durum IN('acik','kapali','incelemede','gizli')), olustu INTEGER NOT NULL, son_hareket INTEGER NOT NULL, kapanma_nedeni TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS mesaj(id INTEGER PRIMARY KEY, talep_id INTEGER NOT NULL REFERENCES talep(id) ON DELETE CASCADE, uretici_id INTEGER NOT NULL REFERENCES kullanici(id) ON DELETE CASCADE,
  gonderen_id INTEGER NOT NULL REFERENCES kullanici(id) ON DELETE CASCADE, metin TEXT NOT NULL, olustu INTEGER NOT NULL, okundu INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sikayet(id INTEGER PRIMARY KEY, tur TEXT NOT NULL CHECK(tur IN('talep','kullanici')), hedef_id INTEGER NOT NULL, sikayetci_id INTEGER NOT NULL, neden TEXT NOT NULL,
  durum TEXT NOT NULL DEFAULT 'yeni', olustu INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS i_talep_durum ON talep(durum, olustu);
CREATE INDEX IF NOT EXISTS i_mesaj ON mesaj(talep_id, uretici_id, id);
CREATE TABLE IF NOT EXISTS puan(id INTEGER PRIMARY KEY, talep_id INTEGER NOT NULL REFERENCES talep(id) ON DELETE CASCADE, veren_id INTEGER NOT NULL REFERENCES kullanici(id) ON DELETE CASCADE,
  alan_id INTEGER NOT NULL REFERENCES kullanici(id) ON DELETE CASCADE, yildiz INTEGER NOT NULL CHECK(yildiz BETWEEN 1 AND 5), yorum TEXT NOT NULL DEFAULT '', olustu INTEGER NOT NULL,
  UNIQUE(talep_id, veren_id, alan_id));
CREATE INDEX IF NOT EXISTS i_puan_alan ON puan(alan_id, id);`);
/* eski veritabanına yeni sütunlar */
for (const [t, c] of [["kullanici", "hakkinda TEXT NOT NULL DEFAULT ''"], ["kullanici", "malzemeler TEXT NOT NULL DEFAULT ''"], ["talep", "hedef_uretici_id INTEGER"]])
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }

const q = sql => db.prepare(sql);
const simdi = () => Date.now();
const hash = s => crypto.createHash("sha256").update(s).digest("hex");
function sifreOzet(sifre, tuz) { return crypto.scryptSync(sifre, tuz, 64).toString("hex"); }
function hata(kod, mesaj) { const e = new Error(mesaj); e.kod = kod; return e; }
const metin = (v, en, ad, zorunlu = true) => { const s = String(v ?? "").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim(); if (zorunlu && !s) throw hata(400, ad + " boş olamaz."); if (s.length > en) throw hata(400, ad + " çok uzun."); return s; };
const kKamu = k => k && Object.assign({ id: k.id, ad: k.ad, sehir: k.sehir, tur: k.tur, durum: k.durum, hakkinda: k.hakkinda || "", malzemeler: (k.malzemeler || "").split(",").filter(Boolean) }, puanOzet(k.id));
function puanOzet(id) { const r = db.prepare(`SELECT AVG(yildiz) o, COUNT(*) c FROM puan WHERE alan_id=?`).get(id); return { puan: r.c ? Math.round(r.o * 10) / 10 : 0, puanSayisi: r.c }; }

/* ---- hız sınırı (IP ve kullanıcı başına, bellekte) ---- */
const kova = new Map();
function sinir(anahtar, adet, sure) {
  const t = simdi(), L = (kova.get(anahtar) || []).filter(x => t - x < sure);
  if (L.length >= adet) throw hata(429, "Çok sık deniyorsun, biraz sonra tekrar dene.");
  L.push(t); kova.set(anahtar, L);
}
setInterval(() => { const t = simdi(); for (const [k, L] of kova) if (!L.some(x => t - x < GUN)) kova.delete(k); }, 3600000).unref();

/* ---- otomatik bakım: 30 gün hareketsiz açık talepler kapanır, eski oturumlar silinir ---- */
function bakim() {
  const t = simdi();
  q(`UPDATE talep SET durum='kapali', kapanma_nedeni='30 gün cevap gelmedi' WHERE durum='acik' AND son_hareket < ?`).run(t - TALEP_OMUR);
  q(`DELETE FROM oturum WHERE son < ?`).run(t - OTURUM_OMUR);
}
bakim(); setInterval(bakim, 3600000).unref();

/* ---- oturum ---- */
function oturumAc(k) { const b = crypto.randomBytes(32).toString("base64url"); q(`INSERT INTO oturum VALUES(?,?,?,?)`).run(hash(b), k.id, simdi(), simdi()); return b; }
function kimlik(req) {
  const m = /^Bearer\s+([\w-]{20,100})$/.exec(req.headers.authorization || ""); if (!m) return null;
  const o = q(`SELECT * FROM oturum WHERE belirtec=?`).get(hash(m[1])); if (!o) return null;
  const k = q(`SELECT * FROM kullanici WHERE id=?`).get(o.kullanici_id); if (!k || k.durum === "engelli") return null;
  if (simdi() - o.son > 600000) q(`UPDATE oturum SET son=? WHERE belirtec=?`).run(simdi(), o.belirtec);
  k.belirtec = o.belirtec; return k;
}
const gerek = k => { if (!k) throw hata(401, "Önce giriş yap."); return k; };
const yonetici = k => { gerek(k); if (k.tur !== "yonetici") throw hata(403, "Bu bölüm sadece yönetici için."); return k; };

/* ---- fotoğraf: yalnız JPEG/PNG, en fazla 2 MB ---- */
function fotoKaydet(b64) {
  if (!b64) return "";
  const buf = Buffer.from(String(b64), "base64");
  if (buf.length < 100 || buf.length > 2 * 1024 * 1024) throw hata(400, "Fotoğraf çok büyük ya da bozuk.");
  const jpg = buf[0] === 0xFF && buf[1] === 0xD8, png = buf.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!jpg && !png) throw hata(400, "Sadece JPEG ya da PNG fotoğraf yüklenebilir.");
  const ad = crypto.randomBytes(12).toString("hex") + (jpg ? ".jpg" : ".png");
  fs.writeFileSync(path.join(FOTO, ad), buf); return ad;
}

/* ---- talep görünümü ---- */
function talepJson(t, k) {
  const m = q(`SELECT ad, sehir FROM kullanici WHERE id=?`).get(t.musteri_id) || {};
  const o = { id: t.id, baslik: t.baslik, aciklama: t.aciklama, olcu: t.olcu, adet: t.adet, malzeme: t.malzeme, sehir: t.sehir, foto: t.foto ? "/foto/" + t.foto : "",
    durum: t.durum, olustu: t.olustu, kapanmaNedeni: t.kapanma_nedeni, musteri: m.ad || "", musteriId: t.musteri_id, hedefUreticiId: t.hedef_uretici_id || 0, benim: !!k && k.id === t.musteri_id };
  if (k && k.id === t.musteri_id) o.konusmaSayisi = q(`SELECT COUNT(DISTINCT uretici_id) c FROM mesaj WHERE talep_id=?`).get(t.id).c;
  return o;
}
function talepGorebilir(t, k) {
  if (!t) return false;
  if (k && (k.tur === "yonetici" || k.id === t.musteri_id)) return true;
  if (t.hedef_uretici_id && !(k && k.id === t.hedef_uretici_id)) return false;
  if (t.durum !== "acik" && !(k && q(`SELECT 1 FROM mesaj WHERE talep_id=? AND uretici_id=?`).get(t.id, k.id))) return false;
  return !!k && k.tur === "uretici";
}

/* ---- yollar ---- */
const Y = [];
const yol = (yontem, desen, f) => Y.push({ yontem, desen: new RegExp("^" + desen.replace(/:(\w+)/g, "(?<$1>\\d+)") + "$"), f });

yol("GET", "/saglik", () => ({ tamam: true }));
yol("GET", "/ayar", () => ({ malzemeler: MALZEME }));

yol("POST", "/kayit", (k, g, req) => {
  sinir("kayit:" + req.ip, 20, 3600000);
  const eposta = metin(g.eposta, 120, "E-posta").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(eposta)) throw hata(400, "E-posta adresi geçersiz.");
  const sifre = String(g.sifre || ""); if (sifre.length < 8 || sifre.length > 200) throw hata(400, "Şifre en az 8 karakter olmalı.");
  const ad = metin(g.ad, 60, "Ad"), sehir = metin(g.sehir, SEHIRLER_MAX, "Şehir");
  const tur = g.tur === "uretici" ? "uretici" : g.tur === "musteri" ? "musteri" : null; if (!tur) throw hata(400, "Hesap türünü seç.");
  if (g.kurallar !== true) throw hata(400, "Kuralları kabul etmeden hesap açılamaz.");
  if (q(`SELECT 1 FROM kullanici WHERE eposta=?`).get(eposta)) throw hata(409, "Bu e-posta ile zaten hesap var. Giriş yap.");
  const tuz = crypto.randomBytes(16).toString("hex");
  const r = q(`INSERT INTO kullanici(eposta,ad,sehir,tur,durum,tuz,ozet,olustu) VALUES(?,?,?,?,?,?,?,?)`).run(eposta, ad, sehir, tur, tur === "uretici" ? "bekliyor" : "aktif", tuz, sifreOzet(sifre, tuz), simdi());
  const yeni = q(`SELECT * FROM kullanici WHERE id=?`).get(r.lastInsertRowid);
  return { belirtec: oturumAc(yeni), kullanici: kKamu(yeni) };
});
yol("POST", "/giris", (k, g, req) => {
  sinir("giris:" + req.ip, 30, 900000);
  const eposta = String(g.eposta || "").trim().toLowerCase(), sifre = String(g.sifre || "");
  const u = q(`SELECT * FROM kullanici WHERE eposta=?`).get(eposta);
  const dogru = u && crypto.timingSafeEqual(Buffer.from(sifreOzet(sifre, u.tuz), "hex"), Buffer.from(u.ozet, "hex"));
  if (!dogru) throw hata(401, "E-posta ya da şifre yanlış.");
  if (u.durum === "engelli") throw hata(403, "Bu hesap kapatıldı.");
  return { belirtec: oturumAc(u), kullanici: kKamu(u) };
});
yol("POST", "/cikis", k => { gerek(k); q(`DELETE FROM oturum WHERE belirtec=?`).run(k.belirtec); return { tamam: true }; });
yol("GET", "/ben", k => {
  gerek(k);
  const okunmamis = q(`SELECT COUNT(*) c FROM mesaj m JOIN talep t ON t.id=m.talep_id WHERE m.okundu=0 AND m.gonderen_id<>? AND (t.musteri_id=? OR m.uretici_id=?)`).get(k.id, k.id, k.id).c;
  const o = { kullanici: kKamu(k), okunmamis };
  if (k.tur === "yonetici") o.bekleyen = q(`SELECT COUNT(*) c FROM kullanici WHERE durum='bekliyor'`).get().c + q(`SELECT COUNT(*) c FROM sikayet WHERE durum='yeni'`).get().c;
  return o;
});
yol("DELETE", "/ben", k => { gerek(k); if (k.tur === "yonetici") throw hata(400, "Yönetici hesabı buradan silinemez."); q(`DELETE FROM kullanici WHERE id=?`).run(k.id); return { tamam: true }; });

/* talepler */
yol("POST", "/talep", (k, g) => {
  gerek(k); if (k.tur !== "musteri") throw hata(403, "Talebi sadece müşteri hesapları açabilir.");
  if (q(`SELECT COUNT(*) c FROM talep WHERE musteri_id=? AND durum IN('acik','incelemede')`).get(k.id).c >= 10) throw hata(400, "Aynı anda en fazla 10 açık talebin olabilir.");
  const malzeme = MALZEME.includes(g.malzeme) ? g.malzeme : "Fark etmez";
  const adet = Math.max(1, Math.min(10000, Math.floor(+g.adet || 1)));
  const baslik = metin(g.baslik, 80, "Başlık"), aciklama = metin(g.aciklama, 1500, "Açıklama"), olcu = metin(g.olcu, 80, "Ölçü", false), sehir = metin(g.sehir || k.sehir, SEHIRLER_MAX, "Şehir");
  sinir("talep:" + k.id, 5, GUN);
  const foto = fotoKaydet(g.foto);
  let hedef = null;
  if (g.hedef) { hedef = q(`SELECT * FROM kullanici WHERE id=? AND tur='uretici' AND durum='aktif'`).get(Math.floor(+g.hedef || 0)); if (!hedef) { if (foto) fs.rmSync(path.join(FOTO, foto), { force: true }); throw hata(404, "Bu üretici bulunamadı."); } }
  const r = q(`INSERT INTO talep(musteri_id,baslik,aciklama,olcu,adet,malzeme,sehir,foto,durum,olustu,son_hareket,hedef_uretici_id) VALUES(?,?,?,?,?,?,?,?,'acik',?,?,?)`)
    .run(k.id, baslik, aciklama, olcu, adet, malzeme, sehir, foto, simdi(), simdi(), hedef ? hedef.id : null);
  /* üreticiye doğrudan istek: konuşma müşterinin ilk mesajıyla başlar */
  if (hedef) q(`INSERT INTO mesaj(talep_id,uretici_id,gonderen_id,metin,olustu) VALUES(?,?,?,?,?)`).run(r.lastInsertRowid, hedef.id, k.id, "Yeni istek: " + baslik + "\n" + aciklama, simdi());
  return talepJson(q(`SELECT * FROM talep WHERE id=?`).get(r.lastInsertRowid), k);
});
yol("GET", "/talepler", (k, g, req, u) => {
  gerek(k);
  if (k.tur === "musteri") return { liste: q(`SELECT * FROM talep WHERE musteri_id=? ORDER BY id DESC LIMIT 100`).all(k.id).map(t => talepJson(t, k)) };
  const sehir = (u.searchParams.get("sehir") || "").trim(), malzeme = (u.searchParams.get("malzeme") || "").trim(), once = +u.searchParams.get("once") || 0;
  let sql = `SELECT * FROM talep WHERE durum='acik' AND (hedef_uretici_id IS NULL OR hedef_uretici_id=?)`, p = [k.id];
  if (sehir) { sql += ` AND sehir=?`; p.push(sehir); }
  if (malzeme && MALZEME.includes(malzeme)) { sql += ` AND malzeme=?`; p.push(malzeme); }
  if (once) { sql += ` AND id<?`; p.push(once); }
  return { liste: q(sql + ` ORDER BY id DESC LIMIT 30`).all(...p).map(t => talepJson(t, k)) };
});
yol("GET", "/talep/:id", (k, g, req, u, p) => {
  gerek(k); const t = q(`SELECT * FROM talep WHERE id=?`).get(+p.id);
  if (!talepGorebilir(t, k)) throw hata(404, "Talep bulunamadı ya da kapandı.");
  return talepJson(t, k);
});
yol("POST", "/talep/:id/kapat", (k, g, req, u, p) => {
  gerek(k); const t = q(`SELECT * FROM talep WHERE id=?`).get(+p.id);
  if (!t || (t.musteri_id !== k.id && k.tur !== "yonetici")) throw hata(404, "Talep bulunamadı.");
  q(`UPDATE talep SET durum='kapali', kapanma_nedeni=? WHERE id=?`).run(k.tur === "yonetici" ? "Yönetici kapattı" : "Müşteri kapattı", t.id);
  return { tamam: true };
});

/* mesajlar: her talepte müşteri ile her üretici arasında ayrı konuşma */
function konusmaYetki(k, t, ureticiId) {
  if (!t) throw hata(404, "Talep bulunamadı.");
  if (k.tur === "uretici") { if (ureticiId !== k.id) throw hata(403, "Bu konuşmayı göremezsin."); return; }
  if (k.id !== t.musteri_id && k.tur !== "yonetici") throw hata(403, "Bu konuşmayı göremezsin.");
}
yol("GET", "/talep/:id/konusmalar", (k, g, req, u, p) => {
  gerek(k); const t = q(`SELECT * FROM talep WHERE id=?`).get(+p.id);
  if (!t || (k.id !== t.musteri_id && k.tur !== "yonetici")) throw hata(404, "Talep bulunamadı.");
  return { liste: q(`SELECT g.*, (SELECT metin FROM mesaj WHERE id=g.son_id) son FROM (SELECT m.uretici_id, u.ad, u.sehir, MAX(m.id) son_id, SUM(CASE WHEN m.okundu=0 AND m.gonderen_id<>? THEN 1 ELSE 0 END) okunmamis
     FROM mesaj m JOIN kullanici u ON u.id=m.uretici_id WHERE m.talep_id=? GROUP BY m.uretici_id) g ORDER BY g.son_id DESC`).all(k.id, t.id)
     .map(r => ({ ureticiId: r.uretici_id, ad: r.ad, sehir: r.sehir, son: r.son, okunmamis: r.okunmamis })) };
});
yol("GET", "/talep/:id/mesaj/:uid", (k, g, req, u, p) => {
  gerek(k); const t = q(`SELECT * FROM talep WHERE id=?`).get(+p.id); konusmaYetki(k, t, +p.uid);
  const L = q(`SELECT id, gonderen_id, metin, olustu FROM mesaj WHERE talep_id=? AND uretici_id=? ORDER BY id LIMIT 500`).all(t.id, +p.uid);
  if (k.tur !== "yonetici") q(`UPDATE mesaj SET okundu=1 WHERE talep_id=? AND uretici_id=? AND gonderen_id<>? AND okundu=0`).run(t.id, +p.uid, k.id);
  const ur = q(`SELECT ad, sehir FROM kullanici WHERE id=?`).get(+p.uid) || {};
  const karsiId = k.tur === "uretici" ? t.musteri_id : +p.uid, iki = konusmaIki(t.id, +p.uid);
  const pm = k.tur !== "yonetici" && q(`SELECT yildiz, yorum FROM puan WHERE talep_id=? AND veren_id=? AND alan_id=?`).get(t.id, k.id, karsiId);
  return { talep: talepJson(t, k), uretici: Object.assign({ id: +p.uid, ad: ur.ad || "", sehir: ur.sehir || "" }, puanOzet(+p.uid)), karsiId,
    puanVerebilir: k.tur !== "yonetici" && t.durum === "kapali" && iki, puanim: pm ? { yildiz: pm.yildiz, yorum: pm.yorum } : null, liste: L.map(m => ({ id: m.id, benim: m.gonderen_id === k.id, metin: m.metin, olustu: m.olustu })) };
});
yol("POST", "/talep/:id/mesaj/:uid", (k, g, req, u, p) => {
  gerek(k); sinir("mesaj:" + k.id, 60, 3600000);
  if (k.tur === "uretici" && k.durum !== "aktif") throw hata(403, "Hesabın onaylanınca mesaj yazabilirsin.");
  if (k.tur === "yonetici") throw hata(403, "Yönetici konuşmalara yazamaz.");
  const t = q(`SELECT * FROM talep WHERE id=?`).get(+p.id); konusmaYetki(k, t, +p.uid);
  const ilk = !q(`SELECT 1 FROM mesaj WHERE talep_id=? AND uretici_id=?`).get(t.id, +p.uid);
  if (ilk && k.tur !== "uretici" && t.hedef_uretici_id !== +p.uid) throw hata(400, "Konuşmayı üretici başlatır.");
  if (t.durum !== "acik" && (ilk || t.durum !== "kapali")) throw hata(400, "Bu talep kapandı.");
  const m = metin(g.metin, 2000, "Mesaj");
  q(`INSERT INTO mesaj(talep_id,uretici_id,gonderen_id,metin,olustu) VALUES(?,?,?,?,?)`).run(t.id, +p.uid, k.id, m, simdi());
  q(`UPDATE talep SET son_hareket=? WHERE id=?`).run(simdi(), t.id);
  return { tamam: true };
});
yol("GET", "/mesajlar", k => {
  gerek(k);
  const rows = q(`SELECT g.*, (SELECT metin FROM mesaj WHERE id=g.son_id) son, (SELECT olustu FROM mesaj WHERE id=g.son_id) zaman FROM (SELECT m.talep_id, m.uretici_id, MAX(m.id) son_id, t.baslik, t.musteri_id,
     SUM(CASE WHEN m.okundu=0 AND m.gonderen_id<>? THEN 1 ELSE 0 END) okunmamis
     FROM mesaj m JOIN talep t ON t.id=m.talep_id WHERE t.musteri_id=? OR m.uretici_id=? GROUP BY m.talep_id, m.uretici_id) g ORDER BY g.son_id DESC LIMIT 100`).all(k.id, k.id, k.id);
  return { liste: rows.map(r => { const karsi = q(`SELECT ad FROM kullanici WHERE id=?`).get(r.musteri_id === k.id ? r.uretici_id : r.musteri_id) || {};
    return { talepId: r.talep_id, ureticiId: r.uretici_id, baslik: r.baslik, karsi: karsi.ad || "", son: r.son, zaman: r.zaman, okunmamis: r.okunmamis }; }) };
});

/* puan: iş bitince (talep kapanınca) iki taraf birbirini 1-5 yıldızla puanlar */
function konusmaIki(talepId, ureticiId) {
  return !!q(`SELECT 1 FROM mesaj m JOIN talep t ON t.id=m.talep_id WHERE m.talep_id=? AND m.uretici_id=? AND m.gonderen_id=t.musteri_id`).get(talepId, ureticiId)
    && !!q(`SELECT 1 FROM mesaj WHERE talep_id=? AND uretici_id=? AND gonderen_id=?`).get(talepId, ureticiId, ureticiId);
}
yol("POST", "/puan", (k, g) => {
  gerek(k); if (k.tur === "yonetici") throw hata(403, "Yönetici puan veremez.");
  sinir("puan:" + k.id, 30, GUN);
  const t = q(`SELECT * FROM talep WHERE id=?`).get(Math.floor(+g.talep || 0)); if (!t) throw hata(404, "Talep bulunamadı.");
  const alan = Math.floor(+g.alan || 0), uid = k.tur === "uretici" ? k.id : alan;
  if (k.tur === "uretici" ? alan !== t.musteri_id : k.id !== t.musteri_id) throw hata(403, "Bu kişiyi puanlayamazsın.");
  if (!konusmaIki(t.id, uid)) throw hata(403, "Sadece karşılıklı yazıştığın kişiyi puanlayabilirsin.");
  if (t.durum !== "kapali") throw hata(400, "Puan, iş bitip talep kapandıktan sonra verilir.");
  const yildiz = Math.floor(+g.yildiz || 0); if (yildiz < 1 || yildiz > 5) throw hata(400, "1 ile 5 arasında yıldız seç.");
  const yorum = metin(g.yorum, 300, "Yorum", false);
  q(`INSERT INTO puan(talep_id,veren_id,alan_id,yildiz,yorum,olustu) VALUES(?,?,?,?,?,?) ON CONFLICT(talep_id,veren_id,alan_id) DO UPDATE SET yildiz=excluded.yildiz, yorum=excluded.yorum, olustu=excluded.olustu`)
    .run(t.id, k.id, alan, yildiz, yorum, simdi());
  return Object.assign({ tamam: true }, puanOzet(alan));
});
/* profil: üretici kendini tanıtır, şehir ve malzeme seçer */
yol("POST", "/ben", (k, g) => {
  gerek(k);
  const sehir = metin(g.sehir ?? k.sehir, SEHIRLER_MAX, "Şehir"), hakkinda = metin(g.hakkinda ?? k.hakkinda, 600, "Tanıtım yazısı", false);
  const malz = Array.isArray(g.malzemeler) ? [...new Set(g.malzemeler.filter(m => MALZEME.includes(m) && m !== "Fark etmez"))].join(",") : (k.malzemeler || "");
  q(`UPDATE kullanici SET sehir=?, hakkinda=?, malzemeler=? WHERE id=?`).run(sehir, hakkinda, malz, k.id);
  return { kullanici: kKamu(q(`SELECT * FROM kullanici WHERE id=?`).get(k.id)) };
});
yol("GET", "/kullanici/:id", (k, g, req, u, p) => {
  gerek(k); const x = q(`SELECT * FROM kullanici WHERE id=? AND durum='aktif'`).get(+p.id);
  if (!x || x.tur === "yonetici") throw hata(404, "Kullanıcı bulunamadı.");
  const o = kKamu(x); delete o.durum;
  o.yorumlar = q(`SELECT p.yildiz, p.yorum, p.olustu, v.ad FROM puan p JOIN kullanici v ON v.id=p.veren_id WHERE p.alan_id=? ORDER BY p.id DESC LIMIT 20`).all(x.id);
  if (x.tur === "uretici") o.isSayisi = q(`SELECT COUNT(DISTINCT talep_id) c FROM mesaj WHERE uretici_id=?`).get(x.id).c;
  return o;
});
yol("GET", "/ureticiler", (k, g, req, u) => {
  gerek(k);
  const sehir = (u.searchParams.get("sehir") || "").trim(), malzeme = (u.searchParams.get("malzeme") || "").trim();
  let sql = `SELECT * FROM kullanici WHERE tur='uretici' AND durum='aktif'`, p = [];
  if (sehir) { sql += ` AND sehir=?`; p.push(sehir); }
  if (malzeme && MALZEME.includes(malzeme) && malzeme !== "Fark etmez") { sql += ` AND (','||malzemeler||',') LIKE ?`; p.push("%," + malzeme + ",%"); }
  const L = q(sql + ` LIMIT 500`).all(...p).map(kKamu).map(x => { delete x.durum; return x; });
  L.sort((a, b) => (b.puan - a.puan) || (b.puanSayisi - a.puanSayisi) || (b.id - a.id));
  return { liste: L.slice(0, 100) };
});

/* şikayet: şikayet edilen talep yönetici bakana kadar gizlenir */
yol("POST", "/sikayet", (k, g) => {
  gerek(k); sinir("sikayet:" + k.id, 10, GUN);
  const tur = g.tur === "kullanici" ? "kullanici" : "talep", hedef = Math.floor(+g.hedef || 0), neden = metin(g.neden, 300, "Neden");
  if (tur === "talep") { const t = q(`SELECT * FROM talep WHERE id=?`).get(hedef); if (!talepGorebilir(t, k)) throw hata(404, "Talep bulunamadı."); if (t.durum === "acik") q(`UPDATE talep SET durum='incelemede' WHERE id=?`).run(hedef); }
  else if (!q(`SELECT 1 FROM kullanici WHERE id=?`).get(hedef)) throw hata(404, "Kullanıcı bulunamadı.");
  q(`INSERT INTO sikayet(tur,hedef_id,sikayetci_id,neden,olustu) VALUES(?,?,?,?,?)`).run(tur, hedef, k.id, neden, simdi());
  return { tamam: true };
});

/* yönetici */
yol("GET", "/yonetim", k => {
  yonetici(k); const t0 = simdi() - GUN, s = sql => q(sql).get(t0).c;
  return {
    gunluk: { yeniKullanici: s(`SELECT COUNT(*) c FROM kullanici WHERE olustu>?`), yeniTalep: s(`SELECT COUNT(*) c FROM talep WHERE olustu>?`), mesaj: s(`SELECT COUNT(*) c FROM mesaj WHERE olustu>?`) },
    toplam: { musteri: q(`SELECT COUNT(*) c FROM kullanici WHERE tur='musteri'`).get().c, uretici: q(`SELECT COUNT(*) c FROM kullanici WHERE tur='uretici' AND durum='aktif'`).get().c, acikTalep: q(`SELECT COUNT(*) c FROM talep WHERE durum='acik'`).get().c },
    bekleyenler: q(`SELECT * FROM kullanici WHERE durum='bekliyor' ORDER BY id LIMIT 100`).all().map(u => Object.assign(kKamu(u), { eposta: u.eposta, olustu: u.olustu })),
    sikayetler: q(`SELECT * FROM sikayet WHERE durum='yeni' ORDER BY id LIMIT 100`).all().map(x => {
      const h = x.tur === "talep" ? q(`SELECT baslik ad, durum FROM talep WHERE id=?`).get(x.hedef_id) : q(`SELECT ad, durum FROM kullanici WHERE id=?`).get(x.hedef_id);
      return { id: x.id, tur: x.tur, hedefId: x.hedef_id, hedef: h ? h.ad : "(silinmiş)", hedefDurum: h ? h.durum : "", neden: x.neden, olustu: x.olustu }; })
  };
});
yol("POST", "/yonetim/kullanici/:id", (k, g, req, u, p) => {
  yonetici(k); const h = q(`SELECT * FROM kullanici WHERE id=?`).get(+p.id); if (!h || h.tur === "yonetici") throw hata(404, "Kullanıcı bulunamadı.");
  const islem = g.islem;
  if (islem === "onayla") q(`UPDATE kullanici SET durum='aktif' WHERE id=?`).run(h.id);
  else if (islem === "engelle") { q(`UPDATE kullanici SET durum='engelli' WHERE id=?`).run(h.id); q(`DELETE FROM oturum WHERE kullanici_id=?`).run(h.id); q(`UPDATE talep SET durum='gizli' WHERE musteri_id=? AND durum IN('acik','incelemede')`).run(h.id); }
  else if (islem === "ac") q(`UPDATE kullanici SET durum='aktif' WHERE id=?`).run(h.id);
  else throw hata(400, "Bilinmeyen işlem.");
  return { tamam: true };
});
yol("POST", "/yonetim/talep/:id", (k, g, req, u, p) => {
  yonetici(k); const t = q(`SELECT * FROM talep WHERE id=?`).get(+p.id); if (!t) throw hata(404, "Talep bulunamadı.");
  if (g.islem === "gizle") q(`UPDATE talep SET durum='gizli' WHERE id=?`).run(t.id);
  else if (g.islem === "yayinla") q(`UPDATE talep SET durum='acik', son_hareket=? WHERE id=?`).run(simdi(), t.id);
  else throw hata(400, "Bilinmeyen işlem.");
  return { tamam: true };
});
yol("POST", "/yonetim/sikayet/:id", (k, g, req, u, p) => {
  yonetici(k); q(`UPDATE sikayet SET durum='bakildi' WHERE id=?`).run(+p.id); return { tamam: true };
});

/* ---- HTTP ---- */
function cors(req, res) {
  const o = req.headers.origin;
  if (o && KOKEN.includes(o)) { res.setHeader("Access-Control-Allow-Origin", o); res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type"); res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS"); res.setHeader("Access-Control-Max-Age", "86400"); }
}
/* İleride web sitesi (layerly.artststudio.com, sonra layerly.com): SITE_DIZIN verilirse o klasördeki sayfalar sunulur,
   API aynı adreste /api altında çalışır. Verilmezse sunucu sadece API'dir. */
const SITE = process.env.SITE_DIZIN ? path.resolve(process.env.SITE_DIZIN) : "";
const TURLER = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".apk": "application/vnd.android.package-archive" };
function siteDosya(yol, res) {
  let y; try { y = decodeURIComponent(yol); } catch (e) { y = "/"; }
  if (y.endsWith("/")) y += "index.html";
  const f = path.resolve(SITE, "." + path.posix.normalize(y));
  if (!f.startsWith(SITE + path.sep)) { gonder(res, 404, { hata: "Bulunamadı." }); return; }
  const tur = TURLER[path.extname(f).toLowerCase()];
  fs.readFile(f, (e, b) => {
    if (e || !tur) { fs.readFile(path.join(SITE, "404.html"), (e2, b2) => { res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" }); res.end(e2 ? "Sayfa bulunamadı" : b2); }); return; }
    res.writeHead(200, { "Content-Type": tur, "Cache-Control": tur.startsWith("text/html") ? "no-cache" : "public, max-age=3600", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" }); res.end(b);
  });
}
function gonder(res, kod, veri) { const b = JSON.stringify(veri); res.writeHead(kod, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(b); }
const sunucu = http.createServer((req, res) => {
  req.ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");
  cors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  let u; try { u = new URL(req.url, "http://x"); } catch (e) { gonder(res, 400, { hata: "Geçersiz adres." }); return; }
  const api = u.pathname === "/api" || u.pathname.startsWith("/api/");
  if (api) u.pathname = u.pathname.slice(4) || "/";
  const fm = /^\/foto\/([0-9a-f]{24}\.(jpg|png))$/.exec(u.pathname);
  if (fm && req.method === "GET") {
    const f = path.join(FOTO, fm[1]);
    fs.readFile(f, (e, b) => { if (e) { gonder(res, 404, { hata: "Yok" }); return; } res.writeHead(200, { "Content-Type": fm[2] === "png" ? "image/png" : "image/jpeg", "Cache-Control": "public, max-age=604800", "X-Content-Type-Options": "nosniff" }); res.end(b); });
    return;
  }
  const r = Y.find(y => y.yontem === req.method && y.desen.test(u.pathname));
  if (!r && !api && SITE && req.method === "GET") { siteDosya(u.pathname, res); return; }
  if (!r) { gonder(res, 404, { hata: "Bulunamadı." }); return; }
  const p = r.desen.exec(u.pathname).groups || {};
  let boyut = 0, parca = [], bitti = false;
  req.on("data", c => { boyut += c.length; if (boyut > 4 * 1024 * 1024) { if (!bitti) { bitti = true; gonder(res, 413, { hata: "İstek çok büyük." }); } req.destroy(); } else parca.push(c); });
  req.on("end", () => {
    if (bitti) return;
    try {
      let g = {}; if (parca.length) { try { g = JSON.parse(Buffer.concat(parca).toString("utf8")); } catch (e) { throw hata(400, "Geçersiz istek."); } if (!g || typeof g !== "object") g = {}; }
      gonder(res, 200, r.f(kimlik(req), g, req, u, p));
    } catch (e) { if (e.kod) gonder(res, e.kod, { hata: e.message }); else { console.error(e); gonder(res, 500, { hata: "Sunucuda bir hata oldu." }); } }
  });
});
if (require.main === module) sunucu.listen(PORT, "127.0.0.1", () => console.log("Layerly pazar alanı dinliyor: 127.0.0.1:" + PORT));
module.exports = { sunucu, db, kova };
