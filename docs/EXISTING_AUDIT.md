# Mavjud Ishlar Xaritasi (Audit) — Reviziya 0 (Bootstrap)

Ushbu hujjat `Gemini Bots` omborining dastlabki holati va keyingi arxitektura qarorlarini qayd etadi.

## 1. Dastlabki Holat Auditi

| Imkoniyat / Qism | Holat | Tekshiruv dalili |
|---|---|---|
| Mahalliy papka va kod bazasi | Yo'q | Papkada faqat `Gemini Bots Logo.png` (1254x1254) mavjud; `.git` yo'q |
| Go runtime / agent sikli / gateway | Yo'q | Mashinada `go` o'rnatilmagan va omborda Go kodi yo'q |
| Rust / MSVC / NSIS / WebView2 toolchain | Ishlaydi | `rustc 1.98.0`, `cargo 1.98.0`, VS 18 BuildTools, NSIS, WebView2 `158.0.4370.45` tekshirildi |
| Node.js 24 / Python 3.14 / Git | Ishlaydi | `node v24.18.0`, `npm 11.16.0`, `python 3.14`, `git` (`credential.helper = manager`) |
| Lokal brauzerlar (`msedge`, `chrome`) | Ishlaydi | Ajratilgan `BrowserContext` testlari uchun tizimda mavjud |
| GitHub ombori (`qosimovaumida345-ux/GeminiBots`) | Bo'sh | `git ls-remote` muvaffaqiyatli (`exit 0`), branch/commit yo'q |
| Render live deploy / Stripe live / Cloud sandbox | Tashqi hisob kerak | Render DB/Web/Worker, Stripe price/webhook va signing kalitlari loyiha egasi hisobida sozlanadi |

## 2. Arxitektura Qarori: 4 ta Mustaqil Mahsulot Sirti

Go runtime kodi avvaldan mavjud bo'lmagani va foydalanuvchi mashinasida nol tashqi runtime (Node/Go/Python) bilan bitta NSIS `.exe` orqali ishlashi uchun:

1. **Desktop Oynasi (`apps/desktop`)**: Tauri 2 + React 19 + TypeScript + WebView2.
   - Ishga tushirish: `npm --prefix apps/desktop run dev` (dev) yoki NSIS `.exe`.
   - Sog'lomlik tekshiruvi: sidecar `GET /healthz` va UI asosiy oynasi renderi.
2. **Mahalliy Agent Runtime (`services/runtime`)**: Nativ **Rust** sidecar (`gemini-bots-runtime-x86_64-pc-windows-msvc.exe`).
   - Nega Rust: Windows DPAPI (`CryptProtectData`), Windows Job Objects (process-tree cancel), SQLite WAL (`bundled`) va Tauri 2 sidecar paketlash bitta statik `.exe` ichida hech qanday Go/Python/Node o'rnatishsiz ishlaydi.
   - Ishga tushirish: `cargo run --manifest-path services/runtime/Cargo.toml`
   - Sog'lomlik: `GET http://127.0.0.1:<port>/healthz` va `/readyz`.
3. **Render Cloud Servisi (`services/cloud`)**: Node.js 24 + TypeScript Fastify Web Service + PostgreSQL + Background Worker + Stripe.
   - Ishga tushirish: `npm --prefix services/cloud run dev` va `npm --prefix services/cloud run worker`.
   - Sog'lomlik: `GET /healthz` va `GET /readyz` (PostgreSQL ulanish tekshiruvi).
4. **Sandbox Runner (`services/sandbox`)**: Ajratilgan kod bajarish xizmati (`create`, `connect`, `checkout`, `patch-preview`, `exec`, `artifacts`, `cancel`, `destroy`).
   - Ishga tushirish: `npm --prefix services/sandbox run dev`
   - Sog'lomlik: `GET /healthz` va `GET /readyz`.
