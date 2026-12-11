import React, { useEffect, useRef, useState } from 'react';
import { Maximize2, Pause, Play, Volume2, VolumeX, X } from 'lucide-react';
import { assetUrl } from '../lib/releases';

function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const VideoShowcase: React.FC = () => {
  const inlineVideoRef = useRef<HTMLVideoElement | null>(null);
  const modalVideoRef = useRef<HTMLVideoElement | null>(null);
  const closeModalBtnRef = useRef<HTMLButtonElement | null>(null);
  const latestTimeRef = useRef(0);
  const playingRef = useRef(true);
  const switchingModeRef = useRef(false);
  const wasTheaterOpenRef = useRef(false);

  const [playing, setPlaying] = useState(true);
  const [muted, setMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [theaterOpen, setTheaterOpen] = useState(false);
  const [videoError, setVideoError] = useState(false);

  const videoSrc = assetUrl('gemini_bots_intro.mp4');
  const posterLogo = assetUrl('logo.png');

  const updatePlayingState = (next: boolean) => {
    playingRef.current = next;
    setPlaying(next);
  };

  const openTheater = () => {
    const inlineVid = inlineVideoRef.current;
    if (inlineVid) {
      latestTimeRef.current = inlineVid.currentTime || latestTimeRef.current;
      setCurrentTime(latestTimeRef.current);
      if (!inlineVid.paused) {
        updatePlayingState(true);
      }
      switchingModeRef.current = true;
      inlineVid.pause();
      switchingModeRef.current = false;
    }
    setTheaterOpen(true);
  };

  const closeTheater = () => {
    const modalVid = modalVideoRef.current;
    if (modalVid) {
      latestTimeRef.current = modalVid.currentTime || latestTimeRef.current;
      setCurrentTime(latestTimeRef.current);
      updatePlayingState(!modalVid.paused);
      switchingModeRef.current = true;
      modalVid.pause();
      switchingModeRef.current = false;
    }
    setTheaterOpen(false);
  };

  useEffect(() => {
    if (!theaterOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => {
      closeModalBtnRef.current?.focus();
    }, 10);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeTheater();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [theaterOpen]);

  useEffect(() => {
    if (theaterOpen) {
      wasTheaterOpenRef.current = true;
      const modalVid = modalVideoRef.current;
      if (modalVid) {
        modalVid.muted = muted;
        try {
          modalVid.currentTime = latestTimeRef.current;
        } catch {
          // Wait for metadata if needed
        }
        if (playingRef.current) {
          void modalVid.play().catch(() => {});
        }
      }
    } else if (wasTheaterOpenRef.current) {
      wasTheaterOpenRef.current = false;
      const inlineVid = inlineVideoRef.current;
      if (inlineVid) {
        inlineVid.muted = muted;
        try {
          inlineVid.currentTime = latestTimeRef.current;
        } catch {
          // Ignore seek errors before metadata
        }
        if (playingRef.current) {
          void inlineVid.play().catch(() => {});
        } else {
          inlineVid.pause();
        }
      }
    }
  }, [theaterOpen]);

  const togglePlay = () => {
    const vid = theaterOpen ? modalVideoRef.current : inlineVideoRef.current;
    if (!vid) return;
    if (vid.paused) {
      void vid
        .play()
        .then(() => updatePlayingState(true))
        .catch(() => {});
    } else {
      vid.pause();
      updatePlayingState(false);
    }
  };

  const toggleMute = () => {
    const nextMuted = !muted;
    setMuted(nextMuted);
    if (inlineVideoRef.current) inlineVideoRef.current.muted = nextMuted;
    if (modalVideoRef.current) modalVideoRef.current.muted = nextMuted;
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (duration <= 0) return;
    const rawTime = Number(e.target.value);
    const nextTime = Math.max(0, Math.min(duration, rawTime));
    latestTimeRef.current = nextTime;
    setCurrentTime(nextTime);
    if (inlineVideoRef.current) inlineVideoRef.current.currentTime = nextTime;
    if (modalVideoRef.current) modalVideoRef.current.currentTime = nextTime;
  };

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <section id="showcase-video" className="section-block" aria-labelledby="video-showcase-heading">
      <div className="section-header">
        <span className="section-eyebrow">Studio Walkthrough</span>
        <h2 id="video-showcase-heading" className="section-title">
          See Gemini Minis in live motion.
        </h2>
        <p className="section-subtitle">
          Watch multi-bot orchestration, inline coding workspace diffs, and real Windows automation
          working together inside one cohesive studio.
        </p>
      </div>

      <div className="video-stage-shell">
        <div className="video-window-bar">
          <div className="video-window-brand">
            <img src={posterLogo} alt="" className="video-window-icon" />
            <span>Gemini Minis Studio · 1080p 60fps Showcase</span>
          </div>
          <div className="video-window-badges">
            <span className="status-chip">
              <span className="status-dot-blue" />
              Pure Blue Aura
            </span>
            <button
              type="button"
              className="hud-icon-btn"
              onClick={openTheater}
              aria-label="Open video in theater fullscreen modal"
              title="Theater view"
            >
              <Maximize2 size={16} />
              <span>Theater</span>
            </button>
          </div>
        </div>

        <div className="video-viewport">
          {videoError ? (
            <div className="video-fallback-panel" role="status">
              <img src={posterLogo} alt="Gemini Minis logo" className="video-fallback-logo" />
              <strong>Studio demo video could not be decoded in this browser.</strong>
              <span>
                You can open the direct stream at <code>{videoSrc}</code> or download the Windows
                installer below.
              </span>
            </div>
          ) : (
            <video
              ref={inlineVideoRef}
              src={videoSrc}
              autoPlay
              muted={muted}
              loop
              playsInline
              preload="metadata"
              className="showcase-video-el"
              data-testid="intro-video"
              onPlay={() => updatePlayingState(true)}
              onPause={() => {
                if (!switchingModeRef.current && !theaterOpen) {
                  updatePlayingState(false);
                }
              }}
              onTimeUpdate={(e) => {
                if (!theaterOpen) {
                  const t = e.currentTarget.currentTime;
                  latestTimeRef.current = t;
                  setCurrentTime(t);
                }
              }}
              onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
              onError={() => setVideoError(true)}
              onClick={togglePlay}
            />
          )}

          <div className="video-hud-overlay">
            <div className="video-hud-controls">
              <button
                type="button"
                className="hud-control-btn"
                onClick={togglePlay}
                disabled={videoError}
                aria-label={playing ? 'Pause showcase video' : 'Play showcase video'}
                data-testid="video-play-toggle"
              >
                {playing ? <Pause size={16} /> : <Play size={16} />}
                <span>{playing ? 'Pause' : 'Play'}</span>
              </button>

              <button
                type="button"
                className="hud-control-btn"
                onClick={toggleMute}
                disabled={videoError}
                aria-label={muted ? 'Unmute showcase video' : 'Mute showcase video'}
                data-testid="video-mute-toggle"
              >
                {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                <span>{muted ? 'Unmute' : 'Sound On'}</span>
              </button>

              <div className="video-scrubber-wrap">
                <input
                  type="range"
                  min={0}
                  max={duration > 0 ? duration : 0}
                  step={0.1}
                  value={duration > 0 ? Math.min(currentTime, duration) : 0}
                  onChange={handleSeek}
                  disabled={videoError || duration <= 0}
                  aria-label="Seek showcase video"
                  className="video-scrubber"
                  style={{ '--seek-pct': `${progressPct}%` } as React.CSSProperties}
                />
              </div>

              <span className="video-time-readout num-tabular">
                {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
              </span>

              <button
                type="button"
                className="hud-control-btn"
                onClick={openTheater}
                disabled={videoError}
                aria-label="Open theater modal"
                data-testid="video-theater-open"
              >
                <Maximize2 size={16} />
                <span className="hide-on-mobile">Theater</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {theaterOpen && (
        <div
          className="theater-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Gemini Minis Showcase Theater"
          data-testid="video-theater-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeTheater();
          }}
        >
          <div className="theater-frame">
            <div className="theater-header">
              <div className="video-window-brand">
                <img src={posterLogo} alt="" className="video-window-icon" />
                <strong>Gemini Minis — Studio Intro</strong>
              </div>
              <div className="theater-actions">
                <button
                  type="button"
                  className="hud-control-btn"
                  onClick={toggleMute}
                  aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                >
                  {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                  <span>{muted ? 'Unmute' : 'Sound On'}</span>
                </button>
                <button
                  ref={closeModalBtnRef}
                  type="button"
                  className="hud-control-btn"
                  onClick={closeTheater}
                  aria-label="Close theater modal"
                  data-testid="video-theater-close"
                >
                  <X size={18} />
                  <span>Close</span>
                </button>
              </div>
            </div>
            <video
              ref={modalVideoRef}
              src={videoSrc}
              controls
              muted={muted}
              loop
              playsInline
              className="theater-video-el"
              onLoadedMetadata={(e) => {
                if (latestTimeRef.current > 0) {
                  try {
                    e.currentTarget.currentTime = latestTimeRef.current;
                  } catch {
                    // Ignore seek errors
                  }
                }
                if (playingRef.current) {
                  void e.currentTarget.play().catch(() => {});
                }
              }}
              onPlay={() => updatePlayingState(true)}
              onPause={() => {
                if (!switchingModeRef.current) {
                  updatePlayingState(false);
                }
              }}
              onTimeUpdate={(e) => {
                const t = e.currentTarget.currentTime;
                latestTimeRef.current = t;
                setCurrentTime(t);
              }}
            />
          </div>
        </div>
      )}
    </section>
  );
};
