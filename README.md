# Gemini Minis

Windows uchun o'zbek tilidagi agentli dasturlash va Spark & Minis studiyasi.

## 4 ta Mustaqil Mahsulot Sirti va Tekshiruv Buyruqlari

| Sirt | Joylashuv | Ishga tushirish | Sog'lomlik tekshiruvi |
|---|---|---|---|
| 1. Desktop Oynasi | `apps/desktop` | `npm --prefix apps/desktop run dev` | Sidecar `GET /healthz` + UI oyna |
| 2. Mahalliy Agent Runtime | `services/runtime` | `cargo run --manifest-path services/runtime/Cargo.toml` | `GET http://127.0.0.1:43111/healthz` va `/readyz` |
| 3. Render Cloud Backend + Worker | `services/cloud` | `npm --prefix services/cloud run dev` / `run worker` | `GET http://127.0.0.1:43120/healthz` va `/readyz` |
| 4. Sandbox Runner | `services/sandbox` | `npm --prefix services/sandbox run dev` | `GET http://127.0.0.1:43130/healthz` va `/readyz` |

## Windows Installer Build
```powershell
npm run build:installer
```
Chiqish fayli: `apps/desktop/src-tauri/target/release/bundle/nsis/Gemini Minis_1.4.4_x64-setup.exe`
Android Companion APK: `apps/android/app/build/outputs/apk/release/app-release.apk` (`Gemini.Minis.Companion_1.4.4.apk`)

## Tezkor Testlar
```powershell
npm run test:runtime
npm run test:desktop
npm run test:cloud
npm run test:sandbox
npm run test:e2e
```
