# Gemini Minis — Arxitektura va yo‘l xaritasi (v1.7.7)

## v1.7.7 · Yangi hujjat yaratish

`deepdive_creative.rs` butun ish stoli uchun aniq yangi rasm yoki sahna so‘ralganda ishlaydi. U o‘zbek va ingliz tilidagi cheklangan fe’l, shakl va materiallarni ajratadi. Profil yoki mavjud oyna bilan cheklangan so‘rovlar odatiy oqimda qoladi.

- Blender uchun `blender_scene.py` kompilyatsiya vaqtida runtime ichiga joylanadi. Alohida Blender jarayoni standart sozlamada boshlanadi. Tasdiq shu jarayonning oynasiga, poligonlar, UV, material tuguni va joylangan tekstura tekshiruvlariga bog‘liq. Umumiy model rejalashtiruvchisi Blender interfeysini avvalgi usulda boshqaradi.
- Paint uchun chizish yangi jarayon va fokusdagi oynaga bog‘lanadi. Har bir shakl alohida kvadrat maydonda chiziladi. Chizishdan oldin oq fon va oyna holati, keyin piksellardagi o‘zgarish tekshiriladi. Tasdiqlanmagan bosqich avtomatik takrorlanmaydi.

## v1.7.6 da o‘zgargan oqim

1. `DeepDiveWindow.tsx` avval ixcham yozish maydonini ko‘rsatadi. Matn jo‘natish va mikrofon uchun sessiya ruxsatlari alohida tekshiriladi. `deepdive_shell.rs` faqat shu oynaning ikonasi va AppID’sini belgilaydi.
2. `deepdive.rs` aniq ochish buyruqlarini lokal yo‘lga beradi. Natija tekshiruvdan o‘tmasa, holat `check` bo‘ladi. Shu buyruq model orqali avtomatik takrorlanmaydi. Murakkab topshiriqlar rejalashtiruvchi orqali bajariladi.
3. `computer_use.rs` Windows klaviaturasi va kursorini ishlatadigan amallarni navbatga qo‘yadi. Bekor qilingan vazifaning native ishchisi tugaguncha qulf saqlanadi. Ruxsatli DOM ishlari va rangli ko‘rsatkichlar alohida boshqariladi. Windows fizik kursori bitta.
4. `browser_cdp.rs` DeepDive va boshqa agentlarning profil bo‘yicha ruxsatlarini ajratadi. Aniq rad etilgan ruxsat oldingi sessiya roziligidan ustun turadi.
5. Yangi izlarda runtime versiyasi bor. Oldingi versiyasiz yozuvlar ma’lum bir build tezligini isbotlamaydi. Quyidagi v1.7.5 bo‘limlari tarixiy arxitektura va rejalarga tegishli.

---

## 1. Monorepo xaritasi

| Yo'l | Texnologiya | Mas'uliyat |
|---|---|---|
| `apps/desktop/` | React 18 + Vite + TypeScript | Opal UI, chat, bots, settings, `DeepDiveWindow`, `DeepDiveOverlay`, ovoz profili DSP (`voiceProfile`), SFX (`overlaySfx`). |
| `apps/desktop/src-tauri/` | Tauri v2 + Rust | Windows oyna boshqaruvi, multi-monitor overlay proyeksiyasi, tray, installer (NSIS), updater, sidecar ishga tushirish. |
| `apps/android/` | Kotlin + Gradle | Android ilova (`versionCode = 10705`), mobil sinxronizatsiya va qurilmalararo boshqaruv. |
| `apps/web/` | Web / GitHub Pages | Statik sayt, hujjatlar va yuklab olish sahifasi (`Deploy Web Site to GitHub Pages`). |
| `services/runtime/` | Rust + Axum + Tokio + SQLite | Lokal sidecar API: DeepDive avtonom loop, `computer_use.rs` Win32/UIA/clipboard/drawing Engine, `browser_cdp.rs`, `skydive_native.rs`, lokal Sherpa-ONNX STT (`uz`/`en`/`ru`), xavfsizlik/approval gate, SQLite xotira. |
| `services/cloud/` | Node.js + Fastify + TypeScript + Postgres | Bulutli proxy (`gemini-bots-api.onrender.com`): Auth/JWT, ko'p-provider router (`upstreamRouter.ts`), key pool (`keyPool.ts`), circuit breaker, adaptive latency learning, Groq/Gemini/Cloudflare STT, kvotalar va admin konsol. |
| `services/cloud-worker/` | Cloudflare Workers | Fon vazifalar va asinxron cloud workflow (`worker_mode: cloudflare_workflow`). |
| `services/sandbox/` | Node.js / izolyatsiya | Xavfsiz sandbox ijro muhiti. |
| `packages/` | TypeScript | Umumiy kontraktlar, tiplar va utilitalar. |

---

## 2. Servislararo bog'lanish sxemasi

```mermaid
flowchart LR
    UI["apps/desktop (React/Opal UI)"] -->|"Tauri IPC"| TAURI["src-tauri (Overlay & Windows)"]
    UI -->|"HTTP/SSE localhost"| RT["services/runtime (Rust Sidecar)"]
    RT -->|"HTTPS + JWT + HMAC proof"| CLOUD["services/cloud (Render API)"]
    CLOUD -->|"Auto failover + EWMA latency"| PROV["Free Providers (CF AI, Groq, Gemini, SambaNova, Cerebras, Mistral, Z.AI, NIM, OpenCode)"]
    CLOUD -->|"Async job"| CW["services/cloud-worker (CF Workflows)"]
    CLOUD -->|"SQL"| PG["PostgreSQL"]
    RT -->|"SQLite"| DB["Local DB (deepdive_memory, chats, settings)"]
    RT -->|"Win32 / UIA / SendInput / CF_DIB"| OS["Windows Desktop (Paint, Blender 5.2, Roblox, Telegram)"]
    RT -->|"CDP"| CHROME["Chrome / Edge Active Profile"]
    RT -->|"Sherpa-ONNX CPU INT8"| STT["Local STT (UZ FastConformer / Whisper Base)"]
```

---

## 3. DeepDive v1.7.5 avtonom ijro oqimi

```mermaid
sequenceDiagram
    participant K as Kai (Ovoz / Matn)
    participant O as DeepDive Overlay
    participant R as Runtime (deepdive.rs)
    participant C as Cloud Router (upstreamRouter.ts)
    participant W as Win32 / UIA / CDP

    K->>R: Buyruq (UZ/EN/RU)
    R->>W: Ekran kadri + DWM oynalar + UIA daraxti
    R->>R: lazy_app_addendum (oddiy turn = 0 bayt; Paint/Blender/Canvas/Docs/Game faqat kerak bo'lganda)
    R->>C: Compact payload + rasm (skydive-auto, rapid mode)
    C-->>R: Structured tool call (deepdive_propose)
    loop Har bir asosiy amal va steps[] (maks 16 sub-step)
        R->>R: validate() + is_high_risk_action_for_input()
        alt Yuqori xavfli amal
            R-->>O: phase = approval (foydalanuvchi tasdig'ini kutadi)
        else Oddiy amal
            R->>O: Multi-agent rangli kursor + click SFX / spotlight
            R->>W: UIA / draw_strokes / middle-drag / hotkey hover / CF_DIB snippet
            W-->>R: Patch diff + foreground + readback tekshiruvi
        end
    end
    R->>O: Qisqa vizual javob + SQLite xotiraga saqlash
```

---

## 4. Cloud Router — 16s kechikish ildiz sababi va v1.7.5 yechimi

`req-81` Render logi tahlili:
- Oldingi holatda oddiy Chat (`deepdive: false`) so'rovlari umumiy latency o'rganishsiz har doim `nvidia_nim` (8s timeout) -> `gemini_free` (8s timeout) -> `cloudflare_ai` (741ms model TTFT!) tartibida ketardi (`routing_ms: 16003`, `total_ms: 17502`).
- v1.7.5 da qo'shilgan tuzatishlar (`services/cloud/src/upstreamRouter.ts`):
  1. `ProviderCircuitBreaker` ichida 5 daqiqalik TTL bilan EWMA `generalLatency` / `recordGeneralLatency` qo'shildi. Faqat o'lchangan providerlar joyi almashadi; o'lchanmagan standart tartib saqlanadi.
  2. Timeout, 5xx, 429 va WAF bloklangan providerlar `>= 12_000ms` penalty olib, sog'lom tez provider (`cloudflare_ai` / `groq_free` / `gemini_free`) ortiga suriladi.
  3. Zaxira provider mavjud bo'lganda oddiy chat uchun har bir urinish timeout'i `8_000ms` dan `5_500ms` ga tushirildi; `504` qaytganda zaxira provider bor bo'lsa model tsikli darhol keyingi providerga o'tadi.
  4. `GROQ_FREE_VISION_MODELS` ga ikkinchi vision zaxira modeli (`meta-llama/llama-4-maverick-17b-128e-instruct`) qo'shildi (`qwen/qwen3.8-27b` birinchi bo'lib qoladi).

---

## 5. v1.7.5 da nima bajarildi vs v1.8 / v2.0 yo'l xaritasi

### v1.7.5
- **Win32 chizish (`draw_strokes`):** `MOUSEEVENTF_MOVE_NOCOALESCE`, chiziqli bo'lish (`subdivide_polyline`), Catmull-Rom silliqlash (`catmull_rom_resample`), parametrik shakllar (`circle`, `ellipse`, `arc`, `rect`, `line`, `polygon`, `star`), RAII tugma bo'shatish va kursorni qaytarish guard'lari.
- **Blender 5.2 GUI-only boshqaruv:** Hech qanday Python/`bpy` skriptsiz! Relative `middle` drag (orbit), `shift+middle` drag (pan), `scroll` (zoom), viewport markaziga avtomatik hover + `hotkey`/`press_key`, modifikator RAII guard'lari (`ModifierReleaseGuard`), va focus-loss/Esc bekor qilish.
- **Clipboard ko'prik (`CF_DIB`):** `snippet_clipboard` orqali ixtiyoriy oynani (Paint/Blender) 32-bpp shaffof bo'lmagan `CF_DIB` formatida buferga olish va `clipboard_write` (ixtiyoriy `paste: true`, comm ilovalarda xavfsizlik gate bilan).
- **Xavfsizlik bilan `steps[]` batching:** Bitta model javobida 16 tagacha ketma-ket sub-step; har bir sub-step oldidan `is_high_risk_action_for_input` tekshiruvi.
- **Lazy App Addenda:** Oddiy turn'larda 0 bayt qo'shimcha prompt; faqat Paint, Blender (GUI-only), Excalidraw/Canvas, Google Docs yoki Roblox/Games faol bo'lganda qisqa kontekst qo'shiladi.
- **Paint & Blender avtomatik topish:** `System32\mspaint.exe`, `WindowsApps\mspaint.exe` va `Blender Foundation\Blender *\blender.exe` (eng yangi versiya birinchi).
- **CI barqarorligi:** `apps/desktop/tests/voiceProfile.test.ts` dagi 2-vCPU GitHub Actions jitter flake (`26.16ms vs 25ms`) tuzatildi.
- **Huquqiy attribution:** `THIRD_PARTY_NOTICES.md` da Opensky va BUADive MIT litsenziyalari to'liq keltirildi.

### v1.8 (Keyingi yaqin maqsad)
- To'liq end-to-end bulut +jonli mikrofon + MS Paint -> Excalidraw -> Google Docs zanjirli benchmark'i (foydalanuvchi tasdiqlagan test akkauntlari bilan).
- Real-time adaptive canvas calibration (Paint/Excalidraw tool ribbon ikonlarini UIA + vision kesishmasida avtomatik aniqlash).
- Render `HEAD /` sog'liq tekshiruviga `200 OK` javob qaytarish (hozirda benign `404`).
- Multi-agent parallel vazifalarda navbatdagi kadrni keshlash va kichik ROI diff yuborish (kam token + tezroq TTFT).

### v2.0 (Uzoq muddatli)
- Ixtiyoriy BYOK (foydalanuvchi o'z API kalitlari bilan to'g'ridan-to'g'ri ulanish, Render proksisiz).
- Blender/Paint/Roblox uchun kengaytirilgan UIA + vision ko'rish profillari va qaytadan tiklanuvchi step checkpoint'lari.
- Windows + Android o'rtasida uzluksiz topshiriq uzatish (handoff) va xavfsiz mahalliy ovoz tekshiruvi.

---

## 6. Xavfsizlik eslatmasi

- Hech qachon API kalitlar, `DATABASE_URL` yoki `JWT_SECRET` ni chatga, git commit'ga, loglarga yoki EXE ichiga yozmang.
- Chatga ochiq holda tushgan har qanday ishlab chiqarish kalitlarini provider panelidan darhol **rotate / regenerate** qiling va faqat Render Environment Variables bo'limida saqlang.
