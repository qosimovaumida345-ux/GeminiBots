import React, { useEffect, useState } from 'react';
import { CalendarClock, Loader2, Save, X } from 'lucide-react';
import type { SaveSkillPayload } from '../lib/runtime';
import { useI18n } from '../lib/i18n';

export interface SaveSkillModalProps {
  open: boolean;
  workspaceRoot: string | null;
  conversationId?: string | null;
  runId?: string | null;
  defaultInstructions: string;
  defaultDescription?: string;
  onClose: () => void;
  onSave: (payload: SaveSkillPayload) => Promise<void>;
}

export const SaveSkillModal: React.FC<SaveSkillModalProps> = ({
  open,
  workspaceRoot,
  conversationId = null,
  runId = null,
  defaultInstructions,
  defaultDescription = '',
  onClose,
  onSave,
}) => {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [description, setDescription] = useState(defaultDescription);
  const [scope, setScope] = useState<'workspace' | 'global'>(workspaceRoot ? 'workspace' : 'global');
  const [instructions, setInstructions] = useState(defaultInstructions);
  const [createSchedule, setCreateSchedule] = useState(false);
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5');
  const [timezone, setTimezone] = useState('UTC');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    setName('');
    setDescription(defaultDescription);
    setScope(workspaceRoot ? 'workspace' : 'global');
    setInstructions(defaultInstructions);
    setCreateSchedule(false);
    setCronExpr('0 9 * * 1-5');
    setTimezone('UTC');
  }, [open, defaultInstructions, defaultDescription, workspaceRoot]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Skill Name is required.');
      return;
    }
    if (createSchedule && !cronExpr.trim()) {
      setError('Cron expression is required when scheduling is enabled.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave({
        conversation_id: conversationId || undefined,
        run_id: runId || undefined,
        name: name.trim(),
        description: description.trim() || undefined,
        scope,
        workspace_root: workspaceRoot || undefined,
        instructions: instructions.trim() || undefined,
        create_schedule: createSchedule,
        cron_expr: createSchedule ? cronExpr.trim() : undefined,
        timezone: createSchedule ? timezone.trim() || 'UTC' : undefined,
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to save workflow as skill.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="studio-modal-backdrop"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="studio-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Save Workflow as Skill"
        data-testid="save-skill-modal"
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Save size={16} color="var(--accent-blue)" />
            <h3 style={{ margin: 0, fontSize: 16 }}>{t('skillModal.title')}</h3>
          </div>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 28, padding: '0 8px' }}
            onClick={onClose}
            aria-label={t('modal.close')}
          >
            <X size={14} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'grid', gap: 12, marginTop: 10 }}>
          <label htmlFor="save-skill-name" style={{ display: 'grid', gap: 4 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('skillModal.nameLabel')}</span>
            <input
              id="save-skill-name"
              type="text"
              className="studio-input"
              data-testid="save-skill-name-input"
              placeholder="e.g. Nightly Security Audit"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </label>

          <label htmlFor="save-skill-desc" style={{ display: 'grid', gap: 4 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Description</span>
            <input
              id="save-skill-desc"
              type="text"
              className="studio-input"
              data-testid="save-skill-desc-input"
              placeholder="Concise summary of what this skill automates..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <div style={{ display: 'grid', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Scope</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="group" aria-label="Skill scope">
              <button
                type="button"
                aria-pressed={scope === 'workspace'}
                className={`pill-btn ${scope === 'workspace' ? 'primary' : ''}`}
                data-testid="save-skill-scope-workspace"
                onClick={() => setScope('workspace')}
              >
                Workspace
              </button>
              <button
                type="button"
                aria-pressed={scope === 'global'}
                className={`pill-btn ${scope === 'global' ? 'primary' : ''}`}
                data-testid="save-skill-scope-global"
                onClick={() => setScope('global')}
              >
                Global
              </button>
            </div>
          </div>

          <label htmlFor="save-skill-instructions" style={{ display: 'grid', gap: 4 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Instructions (SKILL.md)
            </span>
            <textarea
              id="save-skill-instructions"
              rows={6}
              className="studio-input"
              style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
              data-testid="save-skill-instructions-input"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </label>

          <div
            style={{
              display: 'grid',
              gap: 8,
              padding: 10,
              borderRadius: 10,
              background: 'var(--chrome)',
              border: '1px solid var(--border)',
            }}
          >
            <label
              htmlFor="save-skill-schedule-toggle"
              style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12.5 }}
            >
              <input
                id="save-skill-schedule-toggle"
                type="checkbox"
                data-testid="save-skill-schedule-toggle"
                checked={createSchedule}
                onChange={(e) => setCreateSchedule(e.target.checked)}
              />
              <CalendarClock size={14} color="var(--accent-blue)" />
              <span>Also create recurring schedule</span>
            </label>

            {createSchedule && (
              <div className="grid-2">
                <label htmlFor="save-skill-cron" style={{ display: 'grid', gap: 4 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Cron Expression</span>
                  <input
                    id="save-skill-cron"
                    type="text"
                    className="studio-input compact"
                    style={{ fontFamily: 'var(--font-mono)' }}
                    data-testid="save-skill-cron-input"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                  />
                </label>
                <label htmlFor="save-skill-tz" style={{ display: 'grid', gap: 4 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Timezone</span>
                  <input
                    id="save-skill-tz"
                    type="text"
                    className="studio-input compact"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                  />
                </label>
              </div>
            )}
          </div>

          {error && (
            <div className="badge danger" role="alert">
              {error}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="pill-btn" onClick={onClose} disabled={saving}>
              {t('skillModal.cancel')}
            </button>
            <button
              type="submit"
              className="pill-btn primary"
              data-testid="save-skill-submit-btn"
              disabled={saving || !name.trim()}
            >
              {saving ? <Loader2 size={14} className="studio-spin" /> : <Save size={14} />}
              {saving ? t('common.saving') : t('skillModal.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
