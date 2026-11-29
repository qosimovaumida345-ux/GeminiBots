import React, { useEffect, useState } from 'react';
import { Plus, Save, Sparkles, RotateCcw, MessageSquare } from 'lucide-react';
import type { BotProfile, RuntimeApiClient } from '../lib/runtime';
import {
  BOT_FINISHES,
  BOT_SHAPES,
  GeminiBot3D,
  getDefaultAvatarForBot,
  type BotAvatarConfig,
  type BotFinish,
  type BotMood,
  type BotShape,
} from './GeminiBot3D';

const MOOD_LIST: { id: BotMood; label: string }[] = [
  { id: 'idle', label: 'Tayyor' },
  { id: 'listening', label: 'Tinglamoqda' },
  { id: 'thinking', label: 'Fikrlamoqda' },
  { id: 'working', label: 'Bajarilmoqda' },
  { id: 'happy', label: 'Muvaffaqiyat' },
  { id: 'waiting', label: 'Tasdiq kutmoqda' },
  { id: 'error', label: 'Xato holati' },
];

interface Props {
  client: RuntimeApiClient;
  bots: BotProfile[];
  selectedBotId: string;
  avatarMap: Record<string, BotAvatarConfig>;
  onAvatarChange: (botId: string, next: BotAvatarConfig) => Promise<void>;
  onSelectForChat: (botId: string) => void;
  onReload: () => Promise<void>;
}

export const BotStudioView: React.FC<Props> = ({
  client,
  bots,
  selectedBotId,
  avatarMap,
  onAvatarChange,
  onSelectForChat,
  onReload,
}) => {
  const [focusedId, setFocusedId] = useState<string>(selectedBotId || bots[0]?.id || 'bot_koordinator');
  const [creating, setCreating] = useState(false);
  const [previewMood, setPreviewMood] = useState<BotMood>('idle');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const [nameInput, setNameInput] = useState('');
  const [roleInput, setRoleInput] = useState('coordinator');
  const [policyInput, setPolicyInput] = useState('balanced');
  const [promptInput, setPromptInput] = useState('');
  const [shapeInput, setShapeInput] = useState<BotShape>('orb');
  const [finishInput, setFinishInput] = useState<BotFinish>('gemini_rainbow');

  const focusedBot = bots.find((b) => b.id === focusedId) || bots[0] || null;

  useEffect(() => {
    if (creating) return;
    if (!focusedBot) return;
    setNameInput(focusedBot.name);
    setRoleInput(focusedBot.role);
    setPolicyInput(focusedBot.model_policy);
    setPromptInput(focusedBot.system_prompt);
    const av = avatarMap[focusedBot.id] || getDefaultAvatarForBot(focusedBot.id, focusedBot.role);
    setShapeInput(av.shape);
    setFinishInput(av.finish);
  }, [focusedBot, creating, avatarMap]);

  const startNewBot = () => {
    setCreating(true);
    setNotice('');
    setNameInput('');
    setRoleInput('specialist');
    setPolicyInput('coding_strong');
    setPromptInput(
      "Siz Gemini Bots studiyasining maxsus mutaxassis botisiz. Vazifani dalillar va testlar bilan tekshirib bajaring.",
    );
    setShapeInput('gem');
    setFinishInput('gemini_rainbow');
  };

  const handleSaveAvatarImmediate = async (shape: BotShape, finish: BotFinish) => {
    setShapeInput(shape);
    setFinishInput(finish);
    if (!creating && focusedBot) {
      await onAvatarChange(focusedBot.id, { shape, finish });
      setNotice('3D ko‘rinish SQLite bazasiga saqlandi.');
    }
  };

  const handleSubmitBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nameInput.trim()) return;
    setSaving(true);
    setNotice('');
    try {
      if (creating) {
        const res = await client.req<{ bot: BotProfile }>('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            name: nameInput.trim(),
            role: roleInput.trim() || 'specialist',
            model_policy: policyInput,
            system_prompt: promptInput,
            enabled_skills: [],
          }),
        });
        await onAvatarChange(res.bot.id, { shape: shapeInput, finish: finishInput });
        setCreating(false);
        setFocusedId(res.bot.id);
        setNotice(`Yangi bot yaratildi: ${res.bot.name}`);
      } else if (focusedBot) {
        await client.req(`/api/bots/${focusedBot.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: nameInput.trim(),
            role: roleInput.trim(),
            model_policy: policyInput,
            system_prompt: promptInput,
            enabled_skills: focusedBot.enabled_skills || [],
          }),
        });
        await onAvatarChange(focusedBot.id, { shape: shapeInput, finish: finishInput });
        setNotice(`Bot yangilandi (yangi v${focusedBot.version + 1} versiya).`);
      }
      await onReload();
    } catch (err: any) {
      setNotice(`Xato: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div>
            <h2 style={{ margin: 0, textWrap: 'balance' }}>Bot Studiyasi (3D)</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Har bir bot uchun real vaqtdagi 3D shakl, material, kayfiyat va versiyalangan yo‘riqnomani sozlang.
            </p>
          </div>
          <button
            type="button"
            className="pill-btn primary"
            data-testid="create-bot-btn"
            onClick={startNewBot}
          >
            <Plus size={14} /> Yangi bot yaratish
          </button>
        </div>

        <div className="bot-studio-grid">
          <div className="panel-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Barcha botlar ({bots.length})
            </strong>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {bots.map((b) => {
                const av = avatarMap[b.id] || getDefaultAvatarForBot(b.id, b.role);
                const active = !creating && focusedBot?.id === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`bot-studio-list-item ${active ? 'active' : ''}`}
                    onClick={() => {
                      setCreating(false);
                      setFocusedId(b.id);
                      setNotice('');
                    }}
                  >
                    <GeminiBot3D shape={av.shape} finish={av.finish} mood="idle" size={44} />
                    <div style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong style={{ fontSize: 13.5 }}>{b.name}</strong>
                        <span className="badge num-tabular">v{b.version}</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {b.role} | {b.model_policy}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <form className="panel-card" onSubmit={handleSubmitBot} style={{ display: 'grid', gap: 14 }}>
            <div className="turntable-stage">
              <GeminiBot3D
                shape={shapeInput}
                finish={finishInput}
                mood={previewMood}
                size={196}
                turntable
                label="3D Bot aylantirish sahnasi"
              />
              <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                3D modelni aylantirish uchun bosing va suring
              </div>

              <div className="mood-strip" role="group" aria-label="3D kayfiyat ko‘rinishi">
                {MOOD_LIST.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`mood-pill ${previewMood === m.id ? 'active' : ''}`}
                    onClick={() => setPreviewMood(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
                3D Shakl (12 ta)
              </div>
              <div className="shape-grid">
                {BOT_SHAPES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    data-testid={`shape-option-${s.id}`}
                    className={`shape-chip ${shapeInput === s.id ? 'active' : ''}`}
                    onClick={() => handleSaveAvatarImmediate(s.id, finishInput)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
                Material va Prizma qoplamasi
              </div>
              <div className="finish-row">
                {BOT_FINISHES.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    data-testid={`finish-option-${f.id}`}
                    className={`finish-chip ${finishInput === f.id ? 'active' : ''}`}
                    onClick={() => handleSaveAvatarImmediate(shapeInput, f.id)}
                  >
                    <span className="finish-swatch" style={{ background: f.swatch }} />
                    <span>{f.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid-2">
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Bot nomi</span>
                <input
                  required
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Masalan: Frontend Ustasi"
                  className="studio-input"
                />
              </label>

              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Rol / Mutaxassislik</span>
                <select
                  value={roleInput}
                  onChange={(e) => setRoleInput(e.target.value)}
                  className="studio-input"
                >
                  <option value="coordinator">coordinator (Reja va muvofiqlashtirish)</option>
                  <option value="builder">builder (Kodlash va patch)</option>
                  <option value="reviewer">reviewer (Tekshiruv va sifat)</option>
                  <option value="researcher">researcher (Tadqiqot va qidiruv)</option>
                  <option value="release">release (Build va chiqarish)</option>
                  <option value="specialist">specialist (Maxsus bot)</option>
                </select>
              </label>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Model siyosati</span>
              <select
                value={policyInput}
                onChange={(e) => setPolicyInput(e.target.value)}
                className="studio-input"
              >
                <option value="balanced">balanced (Muvozanatli)</option>
                <option value="coding_strong">coding_strong (Kuchli kodlash modeli)</option>
                <option value="fast_low_cost">fast_low_cost (Tez va arzon)</option>
                <option value="reasoning">reasoning (Chuqur tahlil)</option>
              </select>
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                System Prompt (har saqlash yangi versiya yaratadi)
              </span>
              <textarea
                rows={4}
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                className="studio-input"
              />
            </label>

            {notice && (
              <div style={{ fontSize: 12.5, color: 'var(--ok)' }}>
                <Sparkles size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                {notice}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', gap: 8 }}>
                {!creating && focusedBot && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => onSelectForChat(focusedBot.id)}
                  >
                    <MessageSquare size={14} /> Chatda ishlatish
                  </button>
                )}
                {creating && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => setCreating(false)}
                  >
                    <RotateCcw size={14} /> Bekor qilish
                  </button>
                )}
              </div>

              <button
                type="submit"
                className="pill-btn primary"
                disabled={saving || !nameInput.trim()}
              >
                <Save size={14} /> {creating ? 'Botni yaratish' : 'Versiya va 3D ko‘rinishni saqlash'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
