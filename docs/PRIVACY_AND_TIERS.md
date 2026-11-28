# Maxfiylik, Ma'lumot Oqimi va Render Tarif Haqiqatlari

## 1. Mahalliy va Bulut Ma'lumotlari Ajratilishi
- **Mahalliy saqlanadiganlar** (`%LOCALAPPDATA%\GeminiBots\studio.db`):
  - Suhbat tarixi, loyiha papka yo'llari, global/workspace system prompt, bot profillari, keshlangan model ro'yxati, lokal jadvallar va test artefaktlari.
  - Shaxsiy API kalitlari (OpenRouter, NVIDIA NIM, OpenAI-compatible va boshqalar) Windows **DPAPI** (`CryptProtectData`) bilan shifrlangan holda faqat shu foydalanuvchi profilida saqlanadi. Diagnostika eksportida API kalitlari, Bearer tokenlar va cookie qiymatlari avtomatik tozalanadi.
- **Bulutga yuboriladiganlar**:
  - *BYOK rejimida*: So'rov to'g'ridan-to'g'ri siz tanlagan provayder endpoint'iga ketadi (`https://openrouter.ai/api/v1`, `https://integrate.api.nvidia.com/v1` yoki siz kiritgan manzil). Sozlamalardagi provayder kartasida ma'lumot qayerga yuborilishi ochiq ko'rsatiladi.
  - *Studio Cloud rejimida*: Auth (PKCE), obuna holati, kvota/usage ledger va cloud sandbox/schedule topshiriqlari Render backendiga ketadi.

## 2. Render Tarif Cheklovlari (Deploy Rejasi)
`render.yaml` Blueprint fayli quyidagi haqiqatlarni hisobga oladi:
1. **Web Service (`plan: free` yoki `starter`)**: Free rejada 15 daqiqa harakatsizlikdan so'ng uxlaydi (50-60 soniya sovuq start). Doimiy SSE va PKCE tezkorligi uchun production'da `starter` ($7/oy) tavsiya etiladi.
2. **PostgreSQL (`plan: free` yoki `basic-256mb`)**: Render Free PostgreSQL **30 kundan keyin muddati tugaydi** (14 kunlik grace period). Production foydalanuvchilar ma'lumotini saqlash uchun pulli PostgreSQL rejasi majburiy.
3. **Background Worker (`services/cloud/src/worker.ts`)**: Render'da `type: worker` xizmati **Free rejada mavjud emas** (kamida `starter` $7/oy talab qiladi). Shu sababli desktop yopiq paytida cloud schedule kafolati aynan Starter+ Worker tarifiga tayanadi; web service ichidagi in-process ticker esa faqat lokal/staging fallback sifatida ishlatiladi.
