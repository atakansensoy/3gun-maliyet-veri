# Layerly pazar alanı ve web sitesi — kurulum notu

Bu klasör henüz hiçbir sunucuya kurulmadı. Kurulum Ati'nin onayıyla yapılacak.

## Ne var
- `server.js`: pazar alanının sunucusu (Node 22+, ek paket yok, SQLite).
- `yonetici.js`: var olan bir hesabı yönetici yapar: `node --no-warnings yonetici.js eposta`.
- `test/api.js`: 33 kontrol.
- `kurulum/`: systemd servisi ve nginx örneği.

## Adres planı
- Şimdilik: `https://layerly.artststudio.com` → web sitesi, `https://layerly.artststudio.com/api` → pazar alanı.
- Sonra: `layerly.com` alınınca nginx'e ve `IZINLI_KOKEN`'e eklenir; uygulama değişmez.
- Uygulama adresi `veri.json` içindeki `pazarApi` alanından okur. Alan boşken uygulamada "Pazar alanı yakında açılıyor" görünür.
  Kurulum bitince sadece `"pazarApi": "https://layerly.artststudio.com/api"` yazılır.

## Ortam değişkenleri
- `PORT` (8787), `VERI_DIZIN` (veritabanı ve fotoğraflar), `SITE_DIZIN` (web sitesi dosyaları, isteğe bağlı),
  `IZINLI_KOKEN` (virgülle; varsayılan uygulama + layerly.artststudio.com + layerly.com).

## Kurulum adımları (onaydan sonra, Hostinger VPS)
1. Node 22 kur, `layerly` kullanıcısı aç, dosyaları `/opt/layerly/pazar` altına koy, `/opt/layerly/veri` ve `/opt/layerly/site` klasörlerini aç.
2. `kurulum/layerly-pazar.service` → `/etc/systemd/system/`, `systemctl enable --now layerly-pazar`.
3. DNS: `layerly` alt alan adı için A kaydı → VPS IP.
4. `kurulum/nginx-layerly.conf` → nginx, sonra `certbot --nginx -d layerly.artststudio.com`.
5. Ati uygulamadan hesap açar, `yonetici.js` ile yönetici yapılır.
6. `veri.json`'a `pazarApi` yazılır; uygulamada Pazar kendiliğinden açılır.
7. Yedek: `/opt/layerly/veri` klasörü günlük yedeklenir.
