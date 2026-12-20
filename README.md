# Scanner-organizing — Lättviktigt Docker-hörn för Post & Backup

Ett fristående, flyttbart litet server-hörn som kan köras bredvid andra projekt (t.ex. `roroordo`) utan att röra deras kod. All data sparas i en enda mapp (`./data`), så den går lätt att lyfta och flytta till en annan server senare.

## Vad den gör
1. **Automatisk OCR-sortering av PDF:er (`POST /api/scan`)**
   - Läser texten i PDF:en (`pdftotext` + `tesseract` på svenska, finska och engelska).
   - Känner igen avsändare (t.ex. `Vero.fi`, `ÅHS`, `Bil`, `Hus`, `Båt`, `Bank`, `Garanti`) och dokumentdatum.
   - Sparar filen i exakt samma struktur som `certifikat-app`:
     `./data/post/<Kategori>/<År>/<YYYY-MM-DD>_<Kategori>[_<Notering>].pdf`
2. **Backup-mottagare för `certifikat-app` (`POST /api/backup`)**
   - Tar emot `backup-*.json` och sparar dem under `./data/backups/<profil>/`.
3. **Enkelt webbgränssnitt (`http://server:8787`)**
   - Ladda upp PDF:er, sök i OCR-text, ladda ner eller ändra sorteringsregler (`./data/rules.json`).

---

## Kom igång på servern (3 steg)

```bash
git clone https://github.com/zalizman/Scanner-organizing.git
cd Scanner-organizing
cp .env.example .env
```

Öppna `.env` och byt ut `API_TOKEN` till en egen hemlig nyckel (t.ex. `openssl rand -hex 24`). Starta sedan:

```bash
docker compose up -d --build
```

Tjänsten lyssnar som standard bara på `127.0.0.1:8787` (så du kan sätta Caddy/Nginx/WireGuard framför med HTTPS).

---

## Skicka direkt från iPhone-genväg (utan att välja kategori!)
I **Genvägar** på iPhone kan du lägga till åtgärden **Hämta innehåll i URL**:
- **URL:** `https://din-domän/api/scan`
- **Metod:** `POST`
- **Rubriker:** `Authorization` = `Bearer DIN_API_TOKEN`
- **Begärandekropp:** `Formulär` → fält `file` = `Genvägsinmatning` (PDF)

---

## Flytta till en annan server senare
1. Stoppa containern: `docker compose down`
2. Kopiera hela mappen `Scanner-organizing` (inklusive `./data` och `.env`) till den nya servern.
3. Kör `docker compose up -d --build` på nya servern — klart!
