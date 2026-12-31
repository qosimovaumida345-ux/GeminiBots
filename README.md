# Gemini Minis

Windows uchun o'zbek tilidagi agentli dasturlash va Spark & Minis studiyasi.

## Cloud va Teamwork · 1.7.8

1. Chatda **Cloud** va **Teamwork** tugmalarini yoqing yoki xabarni `/cloud /teamwork` bilan boshlang. Masalan, `/cloud /teamwork Ruxsatlar tekshiruvini ko‘rib chiq va regressiya testlari rejasini tuz`.
2. Cloud tanlangan loyiha kontekstini serverga yuboradi. Avval qaysi papka tanlanganini tekshiring. Rejim buyruqlari xabar boshida ishlaydi. Matn ichida keltirilgan buyruq ruxsatlarni o‘zgartirmaydi.
3. **Cloud accepted** tasdig‘ini kuting. Faqat server qabul qilgan vazifa kompyuter o‘chganida ham bulutda ishlashi mumkin. Tarmoqqa qaytganda natijalar sinxronlanadi. Oddiy chatda bulut modeli tanlangani vazifa serverga topshirilganini bildirmaydi.
4. 1.7.8 serverida Cloud Teamwork ikkita tahlilchini parallel chaqiradi. Biri reja tuzadi, ikkinchisi tekshiruvlarni taklif qiladi. Ular mustaqil fayl yozmaydi. Amallarni mavjud ruxsatlar bilan bosh agent bajaradi. Har bir tahlilchi model limitidan foydalanadi. Kvota, xizmat uzilishi yoki tasdiq talabi ishni to‘xtatishi mumkin.

Windows oynalari, lokal brauzer va DeepDive boshqaruvi uchun kompyuter yoqilgan bo‘lishi kerak.

## DeepDive · Windows 1.7.8

Mikrofon o‘chiq bo‘lsa, **Ask DeepDive** maydoniga buyruq yozib Enter bosing. Birinchi so‘rovda ruxsatni ko‘rib chiqing. Quyidagi amallar uchun butun ish stolini tanlang.

| Sinash uchun buyruq | Tekshiriladigan natija |
|---|---|
| Blenderda yangi sahnada marmar teksturali halqa yarat | Yangi Blender oynasida UV xaritali torus, materialga ulangan tekstura, kamera va yorug‘lik |
| Blenderda yangi yog‘och teksturali shar yasa | Yangi sahnada silliq shar va yog‘och teksturasi |
| Paintda yangi rasmda doira, uchburchak, kvadrat va yulduz chiz | Yangi oq rasmda to‘rtta shakl so‘ralgan tartibda |

Lokal buyruqda **yangi** yoki **new** so‘zini ishlating. Blender uchun kub, shar, halqa, silindr yoki konusni tanlang. Yog‘och, marmar va katakli teksturalar qurilmada hosil qilinadi. Faqat «teksturali» desangiz, DeepDive shaklga qarab tanlaydi. Blender 5.2 uchun ilovaga kiritilgan qat’iy skript yangi sahna yaratadi. Model yozgan kod bu yo‘lga berilmaydi.

Paint oldindan ochiq bo‘lsa, mavjud rasmni himoya qilish uchun lokal chizish to‘xtaydi. Bo‘sh oq maydonda 1–4 ta shakl chiziladi. Oyna siljisa yoki boshqa oyna fokusni olsa, bajarilgan qadamlar saqlanadi. Yangi ishni saqlash uchun ochilgan dasturda Ctrl+Shift+S bosing.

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
Windows paketi `apps/desktop/src-tauri/target/release/bundle/nsis/` ichida `Gemini Minis_<version>_x64-setup.exe` nomi bilan yaratiladi. Android release paketi `apps/android/app/build/outputs/apk/release/app-release.apk` manziliga yoziladi.

## DeepDive oynasi

Gemini Minis ichida **DeepDive** tugmasini bosing yoki lokal Windows build tayyor bo‘lgach quyidagi buyruqni ishga tushiring.

```powershell
& ".\apps\desktop\src-tauri\target\release\gemini-bots-desktop.exe" --deepdive
```

Bulutni bosish yozish maydonini yig‘adi yoki ochadi. **Shift + Enter** yangi satr qo‘shadi. Birinchi yuborishda ekran ruxsatini ko‘rib chiqing. Matn saqlanadi va tasdiqdan keyingi **Enter** bilan jo‘natiladi. Mikrofon alohida yoqiladi. **…** menyusi boshqaruv tugmalarini ko‘rsatadi. Mustaqil oynani yopish uchun bulut ustida o‘ng tugmani bosing. Faol vazifa bo‘lsa, birinchi bosish uni to‘xtatadi.

## Tezkor Testlar
```powershell
npm run test:runtime
npm run test:desktop
npm run test:cloud
npm run test:sandbox
npm run test:e2e
```
