# Maxfiylik, Ma'lumot Oqimi va Render Tarif Haqiqatlari

## 1. Mahalliy va Bulut Ma'lumotlari Ajratilishi
- **Mahalliy saqlanadiganlar** (`%LOCALAPPDATA%\GeminiBots\studio.db`):
  - Suhbat tarixi, loyiha papka yo'llari, global/workspace system prompt, bot profillari, keshlangan model ro'yxati, lokal jadvallar va test artefaktlari.
  - Google OAuth hamda Render Cloud JWT/refresh tokenlari Windows **DPAPI** (`CryptProtectData`) bilan shifrlangan holda faqat shu foydalanuvchi profilida saqlanadi. Diagnostika eksportida barcha token va shaxsiy kalitlar avtomatik tozalanadi.
  - **Mijoz `.exe` ichida LLM/Voice kalitlari saqlanmaydi**: NVIDIA NIM va OpenRouter API kalitlari faqat Render serveridagi `.env` (`NVIDIA_NIM_API_KEY`, `OPENROUTER_API_KEY`) da turadi.
- **Bulutga yuboriladiganlar (`GEMINI_BOTS_CLOUD_URL`)**:
  - Gemini 4 chat/streaming/vision so'rovlari va OpenRouter TTS/STT ovoz so'rovlari Google OAuth orqali tasdiqlangan Render Cloud JWT bilan `POST /v1/ai/chat/completions`, `/v1/voice/tts` va `/v1/voice/transcribe` orqali proxy qilinadi.
  - Render backend har bir Gmail uchun kunlik token kvotasini (`daily_token_usage`), UZS tariflarni (`Basic - Tekin 5M/kun`, `Pro - 20k UZS/oy 25M/kun`, `Max - 100k UZS/oy 125M/kun`, `Ultra - 200k UZS/oy 500M/kun`), bir martalik aktivatsiya kodlarini (`activation_codes`) va `ADMIN_EMAILS` ro'yxatidagi admin uchun cheksiz ruxsatni nazorat qiladi.
  - *Ixtiyoriy BYOK rejimida*: Foydalanuvchi o'zi alohida kalit kiritsa, u mahalliy DPAPI da saqlanadi.

## 2. Render Tarif Cheklovlari (Deploy Rejasi)
`render.yaml` Blueprint fayli bepul Render Free stackiga moslashtirilgan:
1. **Web Service (`gemini-bots-api`, `plan: free`)**: Free rejada 15 daqiqa harakatsizlikdan so'ng uxlaydi (50-60 soniya sovuq start). Desktop runtime ishga tushganda `/healthz` warm-up ping yuboradi va voice timeout `95s` qilib sozlangan. Doimiy tezlik uchun production'da `starter` ($7/oy) tavsiya etiladi.
2. **PostgreSQL (`gemini-bots-db`, `plan: free`)**: Bepul Blueprint bilan darhol ishga tushadi; Render Free PostgreSQL 30 kundan keyin muddati tugashini inobatga olib muhim ma'lumotlar uchun keyinchalik pulli PostgreSQL (`basic-256mb+`) ga ko'chirish mumkin.
