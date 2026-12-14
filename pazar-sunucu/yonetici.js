// Sunucuda bir kez çalıştırılır: var olan bir hesabı yönetici yapar.  node --no-warnings yonetici.js eposta@ornek.com
"use strict";
const { db } = require("./server.js");
const e = String(process.argv[2] || "").trim().toLowerCase();
const r = db.prepare(`UPDATE kullanici SET tur='yonetici', durum='aktif' WHERE eposta=?`).run(e);
console.log(r.changes ? "Yönetici yapıldı: " + e : "Bu e-posta ile hesap yok. Önce uygulamadan kayıt ol.");
process.exit(0);
