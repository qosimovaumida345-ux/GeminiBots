import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Mic, MicOff, RefreshCw, Volume2, VolumeX, Waves, X } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';
import {
  classifyMicError,
  playVoiceDataUrl,
  splitVoiceSentences,
  startLiveVadCapture,
  stopActiveAudio,
  type LiveVadController,
  type MicErrorKind,
} from '../lib/voiceRecorder';
import { useI18n } from '../lib/i18n';

interface Props {
  open: boolean;
  client: RuntimeApiClient | null;
  activeRunId?: string | null;
  latestAssistantId?: string | null;
  latestAssistantText?: string | null;
  voiceModel: string;
  voiceName: string;
  disableTts?: boolean;
  initialErrorKind?: MicErrorKind | null;
  onTranscriptSend: (text: string) => Promise<void>;
  onBargeInStop?: () => void;
  onClose: () => void;
}

export const VoiceLivePanel: React.FC<Props> = ({
  open,
  client,
  activeRunId = null,
  latestAssistantId = null,
  latestAssistantText = null,
  voiceModel,
  voiceName,
  disableTts = false,
  initialErrorKind = null,
  onTranscriptSend,
  onBargeInStop,
  onClose,
}) => {
  const { locale, t } = useI18n();
  const [micActive, setMicActive] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(!disableTts);
  const [speakingNow, setSpeakingNow] = useState(false);
  const [level, setLevel] = useState(0);
  const [lastTranscript, setLastTranscript] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [micErrorKind, setMicErrorKind] = useState<MicErrorKind | null>(initialErrorKind);
  const [micErrorDetail, setMicErrorDetail] = useState<string>('');
  const [retryNonce, setRetryNonce] = useState(0);

  const vadRef = useRef<LiveVadController | null>(null);
  const bargeGenRef = useRef(0);
  const lastSpokenMsgIdRef = useRef<string | null>(null);

  const localeLabel = locale === 'uz' ? 'UZ' : locale === 'ru' ? 'RU' : 'EN';

  useEffect(() => {
    setMicErrorKind(initialErrorKind);
  }, [initialErrorKind]);

  useEffect(() => {
    if (disableTts) {
      bargeGenRef.current += 1;
      stopActiveAudio();
      setSpeakingNow(false);
      setAutoSpeak(false);
    }
  }, [disableTts]);

  useEffect(() => {
    if (!open) {
      bargeGenRef.current += 1;
      stopActiveAudio();
      setSpeakingNow(false);
      setMicActive(false);
      setLevel(0);
      setMicErrorKind(null);
      setMicErrorDetail('');
      if (vadRef.current) {
        void vadRef.current.stop();
        vadRef.current = null;
      }
      return;
    }

    let cancelled = false;
    setMicErrorKind(null);
    setMicErrorDetail('');
    setStatusNote(t('voice.listening'));

    void startLiveVadCapture({
      onLevel: (rms) => {
        if (!cancelled) setLevel(rms);
      },
      onSpeechStart: () => {
        bargeGenRef.current += 1;
        stopActiveAudio();
        setSpeakingNow(false);
        setStatusNote(t('voice.hearingSpeech'));
        if (client) {
          void client.notifyComputerVoiceOnset(1600).catch(() => {});
        }
        onBargeInStop?.();
      },
      onSpeechCommit: async (capture) => {
        if (cancelled || !client) return;
        setStatusNote(t('voice.transcribing'));
        try {
          const res = await client.transcribeVoice({
            audio_base64: capture.audioBase64 || capture.wavBase64,
            format: capture.format || 'wav',
            hint_lang: locale,
          });
          const transcript = (res?.transcript?.text || '').trim();
          if (!transcript) {
            if (!cancelled) setStatusNote(t('voice.listening'));
            return;
          }
          if (!cancelled) {
            setLastTranscript(transcript);
            setStatusNote(t('voice.sendingTurn'));
          }
          await onTranscriptSend(transcript);
          if (!cancelled) setStatusNote(t('voice.listening'));
        } catch (err: any) {
          if (!cancelled) {
            setStatusNote(err?.message || 'Voice transcription error');
          }
        }
      },
      onError: (err) => {
        if (!cancelled) {
          const info = classifyMicError(err);
          setMicErrorKind(info.code);
          setMicErrorDetail(info.message);
          setStatusNote(info.message);
        }
      },
    })
      .then((ctrl) => {
        if (cancelled) {
          void ctrl.stop();
          return;
        }
        vadRef.current = ctrl;
        setMicActive(true);
        setMicErrorKind(null);
        setMicErrorDetail('');
      })
      .catch((err: any) => {
        if (!cancelled) {
          const info = classifyMicError(err);
          setMicActive(false);
          setMicErrorKind(info.code);
          setMicErrorDetail(info.message);
          setStatusNote(info.message);
        }
      });

    return () => {
      cancelled = true;
      if (vadRef.current) {
        void vadRef.current.stop();
        vadRef.current = null;
      }
    };
  }, [open, client, locale, retryNonce]);

  // Sentence-chunked TTS playback when assistant finishes replying while Live Voice is open
  useEffect(() => {
    if (!open || disableTts || !autoSpeak || !client || activeRunId) return;
    const msgId = latestAssistantId || '';
    const text = (latestAssistantText || '').trim();
    if (!msgId || !text || lastSpokenMsgIdRef.current === msgId) return;
    lastSpokenMsgIdRef.current = msgId;

    const sentences = splitVoiceSentences(text).slice(0, 6);
    if (sentences.length === 0) return;

    const myGen = bargeGenRef.current;
    let aborted = false;

    void (async () => {
      setSpeakingNow(true);
      try {
        for (const chunk of sentences) {
          if (aborted || bargeGenRef.current !== myGen) break;
          const res = await client.synthesizeVoice({
            text: chunk,
            model: voiceModel,
            voice: voiceName,
          });
          if (aborted || bargeGenRef.current !== myGen) break;
          if (!res?.tts?.data_url) continue;
          await new Promise<void>((resolve) => {
            void playVoiceDataUrl(res.tts.data_url, resolve).catch(() => resolve());
          });
        }
      } catch {
        // Non-blocking TTS fallback
      } finally {
        if (!aborted && bargeGenRef.current === myGen) {
          setSpeakingNow(false);
        }
      }
    })();

    return () => {
      aborted = true;
    };
  }, [open, disableTts, autoSpeak, client, activeRunId, latestAssistantId, latestAssistantText, voiceModel, voiceName]);

  if (!open) return null;

  const meterBars = [0.008, 0.018, 0.032, 0.055, 0.085];
  const resolvedErrorMessage =
    micErrorKind === 'permission_denied'
      ? t('voice.permissionDenied')
      : micErrorKind === 'no_device'
        ? t('voice.noDevice')
        : micErrorKind === 'unavailable'
          ? t('voice.unavailable')
          : micErrorKind
            ? micErrorDetail || statusNote || t('voice.unavailable')
            : '';

  return (
    <div className="voice-live-bar" data-testid="voice-live-panel" role="region" aria-label={t('voice.liveTitle')}>
      <div className="voice-live-main">
        <span className={`voice-live-dot ${micActive ? 'live' : ''} ${speakingNow ? 'speaking' : ''}`} />
        <Waves size={14} color="var(--accent-blue)" />
        <strong>{t('voice.liveTitle')}</strong>
        <span className="badge blue">{localeLabel}</span>
        <div className="voice-rms-meter" aria-hidden="true">
          {meterBars.map((th, idx) => (
            <span key={idx} className={`voice-rms-bar ${level >= th ? 'lit' : ''}`} />
          ))}
        </div>
        <span className="voice-live-status">{statusNote || t('voice.listening')}</span>
        {lastTranscript && (
          <span className="voice-live-transcript" data-testid="voice-live-transcript" title={lastTranscript}>
            “{lastTranscript}”
          </span>
        )}
      </div>

      <div className="voice-live-actions">
        {micErrorKind && (
          <button
            type="button"
            className="pill-btn primary"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            data-testid="voice-live-retry-btn"
            onClick={() => {
              setMicErrorKind(null);
              setMicErrorDetail('');
              setRetryNonce((n) => n + 1);
            }}
          >
            <RefreshCw size={11} />
            <span>{t('voice.retryMic')}</span>
          </button>
        )}

        <button
          type="button"
          className={`pill-btn ${!disableTts && autoSpeak ? 'primary' : ''}`}
          style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
          data-testid="voice-live-tts-toggle"
          disabled={disableTts}
          aria-disabled={disableTts}
          title={disableTts ? 'TTS disabled during Computer Use / Skydive sessions' : undefined}
          onClick={() => {
            if (disableTts) return;
            if (autoSpeak) {
              bargeGenRef.current += 1;
              stopActiveAudio();
              setSpeakingNow(false);
            }
            setAutoSpeak((v) => !v);
          }}
        >
          {!disableTts && autoSpeak ? <Volume2 size={12} /> : <VolumeX size={12} />}
          <span>{t('voice.autoSpeak')}</span>
        </button>

        <button
          type="button"
          className="pill-btn"
          style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
          data-testid="voice-live-close-btn"
          onClick={() => {
            bargeGenRef.current += 1;
            stopActiveAudio();
            onClose();
          }}
        >
          {micActive ? <Mic size={12} /> : <MicOff size={12} />}
          <X size={12} />
        </button>
      </div>

      {micErrorKind && (
        <div className="voice-live-error" data-testid="voice-live-error" data-error-kind={micErrorKind} role="alert">
          <AlertCircle size={13} />
          <span>{resolvedErrorMessage}</span>
        </div>
      )}
    </div>
  );
};
