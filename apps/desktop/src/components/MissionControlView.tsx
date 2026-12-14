import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Brain,
  CheckCircle2,
  Cloud,
  FileText,
  GitBranch,
  Network,
  Play,
  Plus,
  Radar,
  RefreshCw,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Users,
  Workflow,
} from 'lucide-react';
import type {
  CloudRunsHealthSnapshot,
  MissionControlSnapshot,
  RuntimeApiClient,
} from '../lib/runtime';
import { ArtifactReviewPanel } from './ArtifactReviewPanel';
import { renderSafeMarkdown } from '../lib/markdown';
import { StudioSelect } from './StudioSelect';
import { useI18n } from '../lib/i18n';

type MissionTab = 'runs' | 'shells' | 'artifacts' | 'knowledge' | 'ci';

interface Props {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  onJumpToConversation?: (convId: string) => void;
}

export const MissionControlView: React.FC<Props> = ({
  client,
  workspaceRoot,
  onJumpToConversation,
}) => {
  const { t } = useI18n();
  const [snap, setSnap] = useState<MissionControlSnapshot | null>(null);
  const [cloudHealth, setCloudHealth] = useState<CloudRunsHealthSnapshot | null>(null);
  const [cloudChecking, setCloudChecking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<MissionTab>('runs');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Quick artifact form
  const [artTitle, setArtTitle] = useState('');
  const [artContent, setArtContent] = useState('');
  const [artType, setArtType] = useState<'plan' | 'walkthrough' | 'spec' | 'report'>('plan');

  // Knowledge form
  const [knowTitle, setKnowTitle] = useState('');
  const [knowCat, setKnowCat] = useState('convention');
  const [knowContent, setKnowContent] = useState('');
  const [knowTags, setKnowTags] = useState('');

  // CI diagnosis input
  const [ciBranch, setCiBranch] = useState('main');
  const [ciRawLog, setCiRawLog] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [next, ch] = await Promise.all([
        client.getMissionControl(workspaceRoot),
        client.getCloudRunsHealth().catch(() => null),
      ]);
      setSnap(next);
      if (ch) setCloudHealth(ch);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Failed to load Mission Control snapshot');
    } finally {
      setLoading(false);
    }
  }, [client, workspaceRoot]);

  const handleCheckCloudHealth = async () => {
    setCloudChecking(true);
    try {
      const ch = await client.getCloudRunsHealth();
      setCloudHealth(ch);
      setNotice(
        ch.api_reachable
          ? `Cloud Run API reachable (${ch.api_latency_ms}ms) · Worker: ${ch.cloud_health?.worker_mode || ch.service_health?.worker_mode || 'local_inline'}`
          : ch.error || 'Cloud Run API unreachable',
      );
    } catch (e: any) {
      setNotice(e?.message || 'Cloud health check failed');
    } finally {
      setCloudChecking(false);
    }
  };

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 4500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const handleStopShell = async (shellId: string) => {
    setBusyId(shellId);
    try {
      await client.stopMissionBgShell(shellId);
      setNotice(`Stopped background shell ${shellId}`);
      await refresh();
    } catch (e: any) {
      setNotice(e?.message || 'Failed to stop shell');
    } finally {
      setBusyId(null);
    }
  };

  const handleKillPort = async (pid: number) => {
    setBusyId(`port_${pid}`);
    try {
      await client.killPort(pid);
      setNotice(`Terminated PID ${pid}`);
      await refresh();
    } catch (e: any) {
      setNotice(e?.message || 'Failed to kill process');
    } finally {
      setBusyId(null);
    }
  };

  const handleReviewArtifact = async (
    artifactId: string,
    decision: 'approve' | 'request_changes',
    note?: string,
  ) => {
    setBusyId(artifactId);
    try {
      await client.reviewWorkspaceArtifact(artifactId, decision, note);
      setNotice(decision === 'approve' ? 'Artifact approved.' : 'Requested changes on artifact.');
      await refresh();
    } catch (e: any) {
      setNotice(e?.message || 'Artifact review failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateQuickArtifact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!artTitle.trim() || !artContent.trim()) return;
    setBusyId('create_art');
    try {
      await client.createWorkspaceArtifact({
        workspace_root: workspaceRoot,
        artifact_type: artType,
        title: artTitle.trim(),
        summary: 'Created via Mission Control',
        content_md: artContent.trim(),
        request_feedback: artType === 'plan',
        mirror_to_workspace: Boolean(workspaceRoot),
      });
      setArtTitle('');
      setArtContent('');
      setNotice('Artifact saved.');
      await refresh();
    } catch (err: any) {
      setNotice(err?.message || 'Failed to create artifact');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveKnowledge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!knowTitle.trim() || !knowContent.trim()) return;
    setBusyId('save_know');
    try {
      await client.saveKnowledge({
        workspace_root: workspaceRoot,
        category: knowCat,
        title: knowTitle.trim(),
        content: knowContent.trim(),
        tags: knowTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      });
      setKnowTitle('');
      setKnowContent('');
      setKnowTags('');
      setNotice('Knowledge saved to workspace brain.');
      await refresh();
    } catch (err: any) {
      setNotice(err?.message || 'Failed to save knowledge');
    } finally {
      setBusyId(null);
    }
  };

  const handleDistillAgents = async () => {
    if (!workspaceRoot) {
      setNotice('Select a workspace folder first to distill AGENTS.md.');
      return;
    }
    setBusyId('distill');
    try {
      const res = await client.distillAgentsMd(workspaceRoot);
      setNotice(`Distilled ${res.entries_written} knowledge entries into AGENTS.md`);
      await refresh();
    } catch (err: any) {
      setNotice(err?.message || 'Failed to distill AGENTS.md');
    } finally {
      setBusyId(null);
    }
  };

  const handleRunCiCheck = async () => {
    if (!workspaceRoot) {
      setNotice('Select a workspace folder first to diagnose CI.');
      return;
    }
    setBusyId('ci_watch');
    try {
      const res = await client.triggerCiWatch({
        workspace_root: workspaceRoot,
        action: ciRawLog.trim() ? 'diagnose_and_plan_fix' : 'watch',
        branch: ciBranch.trim() || 'main',
        ...(ciRawLog.trim() ? { raw_log: ciRawLog.trim() } : {}),
      });
      setNotice(`CI Watch status: ${res.session.status} (${res.session.repo})`);
      await refresh();
    } catch (err: any) {
      setNotice(err?.message || 'CI diagnosis failed');
    } finally {
      setBusyId(null);
    }
  };

  const counts = snap?.counts;

  return (
    <div className="view-scroll" data-testid="mission-control-view">
      <div className="view-container" style={{ display: 'grid', gap: 16 }}>
        <div className="mission-control-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="mission-control-icon-box">
              <Radar size={18} color="var(--accent)" />
            </div>
            <div>
              <h2 style={{ margin: 0, fontSize: 18 }}>{t('mission.title')}</h2>
              <div style={{ fontSize: 12, color: 'var(--text-subtle)' }}>
                {workspaceRoot
                  ? `${t('mission.subtitle')} (${workspaceRoot})`
                  : t('mission.subtitle')}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="pill-btn"
              onClick={() => void refresh()}
              data-testid="mission-refresh-btn"
            >
              <RefreshCw size={13} /> {t('mission.refresh')}
            </button>
          </div>
        </div>

        {notice && (
          <div className="mission-notice-bar" role="status">
            <span>{notice}</span>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 22, padding: '2px 8px', fontSize: 11 }}
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {error && (
          <div className="panel-card" style={{ borderColor: 'var(--danger)' }}>
            <AlertTriangle size={15} color="var(--danger)" /> {error}
          </div>
        )}

        <div className="mission-kpi-grid" data-testid="mission-kpi-grid">
          <div className="mission-kpi-card">
            <div className="mission-kpi-label"><Activity size={13} /> {t('mission.localRuns')}</div>
            <div className="mission-kpi-val">
              {counts?.active_local_runs ?? 0}
              <span className="mission-kpi-sub"> / {counts?.local_runs ?? 0}</span>
            </div>
          </div>
          <div className="mission-kpi-card">
            <div className="mission-kpi-label"><Cloud size={13} /> {t('mission.cloudRuns')}</div>
            <div className="mission-kpi-val">
              {counts?.active_cloud_runs ?? 0}
              <span className="mission-kpi-sub"> / {counts?.cloud_runs ?? 0}</span>
            </div>
          </div>
          <div className="mission-kpi-card">
            <div className="mission-kpi-label"><Terminal size={13} /> {t('mission.shellsPorts')}</div>
            <div className="mission-kpi-val">
              {counts?.bg_shells ?? 0}
              <span className="mission-kpi-sub"> {t('mission.shellsCountSuffix')} · {counts?.ports ?? 0} {t('mission.portsCountSuffix')}</span>
            </div>
          </div>
          <div className="mission-kpi-card">
            <div className="mission-kpi-label"><FileText size={13} /> {t('mission.artifacts')}</div>
            <div className="mission-kpi-val">
              {counts?.pending_artifacts ?? 0}
              <span className="mission-kpi-sub"> {t('mission.pendingSuffix')} / {counts?.artifacts ?? 0} {t('mission.totalSuffix')}</span>
            </div>
          </div>
          <div className="mission-kpi-card">
            <div className="mission-kpi-label"><Brain size={13} /> {t('mission.knowledge')}</div>
            <div className="mission-kpi-val">
              {counts?.knowledge ?? 0}
              <span className="mission-kpi-sub"> · {counts?.workflows ?? 0} {t('mission.workflowsSuffix')}</span>
            </div>
          </div>
          <div className="mission-kpi-card">
            <div className="mission-kpi-label"><GitBranch size={13} /> {t('mission.ciWatch')}</div>
            <div className="mission-kpi-val">{counts?.ci_watches ?? 0}</div>
          </div>
        </div>

        <div
          className="panel-card"
          data-testid="mission-cloud-health-card"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: '10px 14px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Cloud size={15} color={cloudHealth?.api_reachable ? 'var(--ok)' : 'var(--accent)'} />
              <strong style={{ fontSize: 12.5 }}>{t('mission.cloudHealthTitle')}</strong>
            </div>
            <span className={`badge ${cloudHealth?.api_reachable ? 'ok' : ''}`}>
              API: {cloudHealth ? (cloudHealth.api_reachable ? `Online (${cloudHealth.api_latency_ms}ms)` : 'Offline') : 'Checking...'}
            </span>
            <span className="badge blue">
              {t('mission.cloudWorkerLabel')}:{' '}
              {cloudHealth?.cloud_health?.worker_mode ||
                cloudHealth?.service_health?.worker_mode ||
                'local_inline'}
            </span>
            <span
              className={`badge ${
                (cloudHealth?.cloud_health?.memory?.pressure || cloudHealth?.service_health?.memory_pressure) === 'critical'
                  ? 'danger'
                  : (cloudHealth?.cloud_health?.memory?.pressure || cloudHealth?.service_health?.memory_pressure) === 'warn'
                    ? 'warn'
                    : 'ok'
              }`}
            >
              {t('mission.cloudRamLabel')}:{' '}
              {cloudHealth?.cloud_health?.memory
                ? `${cloudHealth.cloud_health.memory.rss_mb}/${cloudHealth.cloud_health.memory.limit_mb} MB`
                : cloudHealth?.service_health?.memory_rss_mb !== undefined
                  ? `${cloudHealth.service_health.memory_rss_mb} MB`
                  : '—'}
            </span>
            {cloudHealth?.cloud_health?.sandbox_mode && (
              <span className="badge">
                {t('mission.cloudSandboxLabel')}: {cloudHealth.cloud_health.sandbox_mode}
              </span>
            )}
          </div>
          <button
            type="button"
            className="pill-btn"
            data-testid="mission-cloud-health-btn"
            disabled={cloudChecking}
            onClick={() => void handleCheckCloudHealth()}
          >
            <RefreshCw size={12} /> {cloudChecking ? t('common.loading') : t('mission.cloudCheckNow')}
          </button>
        </div>

        <div className="mission-tabs" role="tablist" aria-label="Mission Control sections">
          {(
            [
              { id: 'runs', label: t('mission.tabRuns'), Icon: Activity },
              { id: 'shells', label: t('mission.tabShells'), Icon: Terminal },
              { id: 'artifacts', label: t('mission.tabArtifacts'), Icon: FileText },
              { id: 'knowledge', label: t('mission.tabKnowledge'), Icon: BookOpen },
              { id: 'ci', label: t('mission.tabCi'), Icon: GitBranch },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              data-testid={`mission-tab-${id}`}
              className={`pill-btn ${tab === id ? 'primary' : ''}`}
              onClick={() => setTab(id)}
            >
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>

        {loading && !snap ? (
          <div className="panel-card">{t('mission.loadingTelemetry')}</div>
        ) : (
          <>
            {tab === 'runs' && snap && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div className="panel-card">
                  <h3 className="mission-sec-title"><Activity size={15} /> {t('mission.recentRunsTitle')}</h3>
                  {snap.local_runs.length === 0 && snap.cloud_runs.length === 0 ? (
                    <div className="mission-empty">{t('mission.emptyRuns')}</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8 }}>
                      {snap.cloud_runs.map((c) => (
                        <div key={c.cloud_run_id} className="mission-row-item">
                          <Cloud size={14} color={c.status === 'failed' ? '#f87171' : 'var(--accent)'} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                              Cloud Run {c.cloud_run_id} ({c.permission_profile})
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-subtle)' }}>
                              Conv: {c.conversation_id} · Seq {c.last_synced_seq} · {c.pending_patches.length} patch(es)
                            </div>
                            {c.status === 'failed' && c.error_message && (
                              <div
                                data-testid={`mission-cloud-error-${c.cloud_run_id}`}
                                style={{
                                  fontSize: 11.5,
                                  color: '#fca5a5',
                                  marginTop: 4,
                                  lineHeight: 1.35,
                                  wordBreak: 'break-word',
                                }}
                              >
                                {c.error_message}
                              </div>
                            )}
                          </div>
                          <span className={`badge ${c.status === 'completed' ? 'ok' : c.status === 'failed' ? 'danger' : 'warn'}`}>
                            {c.status}
                          </span>
                          {onJumpToConversation && c.conversation_id && (
                            <button
                              type="button"
                              className="pill-btn"
                              style={{ minHeight: 26, padding: '2px 8px', fontSize: 11 }}
                              onClick={() => onJumpToConversation(c.conversation_id)}
                            >
                              Open
                            </button>
                          )}
                        </div>
                      ))}
                      {snap.local_runs.map((r) => (
                        <div key={r.id} className="mission-row-item">
                          <Users size={14} color={r.status === 'failed' ? '#f87171' : 'var(--text-muted)'} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                              {r.conversation_title || r.bot_name} · {r.model_id}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-subtle)' }}>
                              {r.execution_mode} · {r.bot_name}
                            </div>
                            {r.status === 'failed' && r.error_message && (
                              <div
                                style={{
                                  fontSize: 11.5,
                                  color: '#fca5a5',
                                  marginTop: 4,
                                  lineHeight: 1.35,
                                  wordBreak: 'break-word',
                                }}
                              >
                                {r.error_message}
                              </div>
                            )}
                          </div>
                          <span className={`badge ${r.status === 'completed' ? 'ok' : r.status === 'failed' ? 'danger' : ''}`}>
                            {r.status}
                          </span>
                          {onJumpToConversation && (
                            <button
                              type="button"
                              className="pill-btn"
                              style={{ minHeight: 26, padding: '2px 8px', fontSize: 11 }}
                              onClick={() => onJumpToConversation(r.conversation_id)}
                            >
                              Open
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {snap.swarm_tasks.length > 0 && (
                  <div className="panel-card">
                    <h3 className="mission-sec-title"><Users size={15} /> Swarm Workers ({snap.swarm_tasks.length})</h3>
                    <div style={{ display: 'grid', gap: 6 }}>
                      {snap.swarm_tasks.map((s) => (
                        <div key={s.id} className="mission-row-item">
                          <span className="badge">{s.role}</span>
                          <div style={{ flex: 1, minWidth: 0, fontSize: 12.5 }}>
                            <strong>{s.bot_name}</strong> — {s.summary || 'Active task'}
                          </div>
                          <span className="badge">{s.status}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {tab === 'shells' && snap && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div className="panel-card">
                  <h3 className="mission-sec-title"><Terminal size={15} /> Background Shells ({snap.bg_shells.length})</h3>
                  {snap.bg_shells.length === 0 ? (
                    <div className="mission-empty">No active background shells.</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8 }}>
                      {snap.bg_shells.map((sh) => (
                        <div key={sh.id} className="mission-row-item">
                          <Terminal size={14} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>{sh.command}</div>
                            <div style={{ fontSize: 11, color: 'var(--text-subtle)' }}>
                              {sh.id} · PID {sh.pid ?? '—'} · {sh.buffered_lines} lines
                            </div>
                          </div>
                          <span className="badge">{sh.status}</span>
                          {sh.status === 'running' && (
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={busyId === sh.id}
                              onClick={() => void handleStopShell(sh.id)}
                            >
                              <Square size={12} /> Stop
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="panel-card">
                  <h3 className="mission-sec-title"><Network size={15} /> Listening Ports ({snap.ports.length})</h3>
                  {snap.ports.length === 0 ? (
                    <div className="mission-empty">No tracked localhost dev ports listening.</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8 }}>
                      {snap.ports.slice(0, 20).map((p) => (
                        <div key={`${p.port}-${p.pid}`} className="mission-row-item">
                          <span className="badge ok">:{p.port}</span>
                          <div style={{ flex: 1, fontSize: 12.5 }}>
                            {p.process_name} (PID {p.pid})
                          </div>
                          {p.pid > 0 && p.process_name.toLowerCase() !== 'system' && (
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={busyId === `port_${p.pid}`}
                              onClick={() => void handleKillPort(p.pid)}
                            >
                              <Trash2 size={12} /> Kill
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {tab === 'artifacts' && snap && (
              <div style={{ display: 'grid', gap: 14 }}>
                <form className="panel-card" onSubmit={(e) => void handleCreateQuickArtifact(e)} style={{ display: 'grid', gap: 8 }}>
                  <h3 className="mission-sec-title"><Plus size={15} /> Create Plan / Structured Artifact</h3>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <StudioSelect
                      value={artType}
                      options={[
                        { value: 'plan', label: 'Plan (Approval Gate)' },
                        { value: 'spec', label: 'Architecture Spec' },
                        { value: 'walkthrough', label: 'Walkthrough' },
                        { value: 'report', label: 'Audit Report' },
                      ]}
                      onChange={(val) => setArtType(val as any)}
                      ariaLabel="Artifact type"
                      testId="mission-artifact-type-select"
                    />
                    <input
                      type="text"
                      className="studio-input"
                      style={{ flex: 1, minWidth: 200 }}
                      placeholder="Artifact title (e.g. Phase 2 Database Index Plan)"
                      value={artTitle}
                      onChange={(e) => setArtTitle(e.target.value)}
                      data-testid="mission-artifact-title-input"
                    />
                  </div>
                  <textarea
                    className="studio-input"
                    rows={3}
                    placeholder="Markdown content..."
                    value={artContent}
                    onChange={(e) => setArtContent(e.target.value)}
                    data-testid="mission-artifact-content-input"
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="submit"
                      className="pill-btn primary"
                      disabled={busyId === 'create_art' || !artTitle.trim() || !artContent.trim()}
                      data-testid="mission-create-artifact-btn"
                    >
                      <Plus size={13} /> Save Artifact
                    </button>
                  </div>
                </form>

                {snap.artifacts.length === 0 ? (
                  <div className="panel-card mission-empty">No structured artifacts yet.</div>
                ) : (
                  snap.artifacts.map((art) => (
                    <ArtifactReviewPanel
                      key={art.id}
                      artifact={art}
                      busy={busyId === art.id}
                      onReview={handleReviewArtifact}
                    />
                  ))
                )}
              </div>
            )}

            {tab === 'knowledge' && snap && (
              <div style={{ display: 'grid', gap: 14 }}>
                <form className="panel-card" onSubmit={(e) => void handleSaveKnowledge(e)} style={{ display: 'grid', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <h3 className="mission-sec-title" style={{ margin: 0 }}>
                      <Brain size={15} /> Workspace Knowledge & AGENTS.md Distiller
                    </h3>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={busyId === 'distill' || !workspaceRoot}
                      onClick={() => void handleDistillAgents()}
                      data-testid="mission-distill-agents-btn"
                    >
                      <Sparkles size={13} /> Distill to AGENTS.md
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <StudioSelect
                      value={knowCat}
                      options={[
                        { value: 'convention', label: 'Convention' },
                        { value: 'architecture', label: 'Architecture' },
                        { value: 'pitfall', label: 'Pitfall' },
                        { value: 'command', label: 'Command' },
                        { value: 'decision', label: 'Decision' },
                      ]}
                      onChange={setKnowCat}
                      ariaLabel="Knowledge category"
                      testId="mission-knowledge-cat-select"
                    />
                    <input
                      type="text"
                      className="studio-input"
                      style={{ flex: 1, minWidth: 180 }}
                      placeholder="Rule / fact title"
                      value={knowTitle}
                      onChange={(e) => setKnowTitle(e.target.value)}
                      data-testid="mission-knowledge-title-input"
                    />
                    <input
                      type="text"
                      className="studio-input"
                      style={{ width: 160 }}
                      placeholder="Tags (comma-sep)"
                      value={knowTags}
                      onChange={(e) => setKnowTags(e.target.value)}
                    />
                  </div>
                  <textarea
                    className="studio-input"
                    rows={2}
                    placeholder="Exact convention, pitfall, or command bots should always remember..."
                    value={knowContent}
                    onChange={(e) => setKnowContent(e.target.value)}
                    data-testid="mission-knowledge-content-input"
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="submit"
                      className="pill-btn primary"
                      disabled={busyId === 'save_know' || !knowTitle.trim() || !knowContent.trim()}
                      data-testid="mission-save-knowledge-btn"
                    >
                      <CheckCircle2 size={13} /> Save Knowledge
                    </button>
                  </div>
                </form>

                <div className="panel-card">
                  <h3 className="mission-sec-title"><BookOpen size={15} /> Stored Rules ({snap.knowledge.length})</h3>
                  {snap.knowledge.length === 0 ? (
                    <div className="mission-empty">No knowledge entries saved for this workspace yet.</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8 }}>
                      {snap.knowledge.map((k) => (
                        <div key={k.id} className="mission-row-item">
                          <span className="badge">{k.category}</span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: 12.5 }}>{k.title}</div>
                            <div style={{ fontSize: 12, color: 'var(--text-subtle)' }}>{k.content}</div>
                          </div>
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => void client.deleteKnowledge(k.id).then(() => refresh())}
                            aria-label={`Delete ${k.title}`}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="panel-card">
                  <h3 className="mission-sec-title"><Workflow size={15} /> Recent Codebase Workflows ({snap.workflows.length})</h3>
                  {snap.workflows.length === 0 ? (
                    <div className="mission-empty">No workflow orchestrations executed yet.</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8 }}>
                      {snap.workflows.map((wf) => (
                        <div key={wf.id} className="mission-row-item">
                          <Play size={13} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: 12.5 }}>{wf.name}</div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-subtle)' }}>
                              {wf.language} · {wf.duration_ms}ms · {wf.steps_json.length} stage(s)
                            </div>
                          </div>
                          <span className={`badge ${wf.status === 'completed' ? 'ok' : 'danger'}`}>{wf.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {tab === 'ci' && snap && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
                  <h3 className="mission-sec-title"><GitBranch size={15} /> Autonomous CI Watch & Fix Planner</h3>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      className="studio-input"
                      style={{ width: 160 }}
                      placeholder="Branch (main)"
                      value={ciBranch}
                      onChange={(e) => setCiBranch(e.target.value)}
                    />
                    <button
                      type="button"
                      className="pill-btn primary"
                      disabled={busyId === 'ci_watch' || !workspaceRoot}
                      onClick={() => void handleRunCiCheck()}
                      data-testid="mission-ci-watch-btn"
                    >
                      <GitBranch size={13} /> {busyId === 'ci_watch' ? 'Analyzing...' : 'Check / Diagnose CI'}
                    </button>
                  </div>
                  <textarea
                    className="studio-input"
                    rows={2}
                    placeholder="Optional: paste raw compiler/test error log to generate an instant file:line fix plan locally..."
                    value={ciRawLog}
                    onChange={(e) => setCiRawLog(e.target.value)}
                  />
                </div>

                {snap.ci_watches.length === 0 ? (
                  <div className="panel-card mission-empty">No CI watch diagnostics recorded yet.</div>
                ) : (
                  snap.ci_watches.map((ci) => (
                    <div key={ci.id} className="panel-card" style={{ display: 'grid', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <GitBranch size={14} />
                        <strong>{ci.repo}</strong>
                        <span className="badge">{ci.branch}</span>
                        <span className={`badge ${ci.status === 'passed' ? 'ok' : ci.status === 'needs_fix' ? 'danger' : 'warn'}`} style={{ marginLeft: 'auto' }}>
                          {ci.status}
                        </span>
                      </div>
                      {ci.fix_plan_md && (
                        <div
                          className="markdown-body"
                          style={{ fontSize: 12.5 }}
                          dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(ci.fix_plan_md) }}
                        />
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
