import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parseComposerSlashModes } from '../src/App';
import { ApprovalCard } from '../src/components/ApprovalCard';
import { ImageGenerationCard } from '../src/components/ImageGenerationCard';
import { ModelsStudioView } from '../src/components/ModelsStudioView';
import {
  APP_VERSION,
  formatModelDisplayName,
  RuntimeApiClient,
  type ActiveImageGenerationJob,
  type GeneratedImageItem,
  type ModelMetadata,
} from '../src/lib/runtime';

describe('Nano Banana Image Generation, Gemini 4 Vision/Apex & v1.0.4 UI', () => {
  it('bumps APP_VERSION to 1.0.4 and resolves all 7 Gemini 4 display names', () => {
    expect(APP_VERSION).toBe('1.0.4');
    expect(formatModelDisplayName('gemini-4-ultra')).toBe('Gemini 4 Kripton (Leaked)');
    expect(formatModelDisplayName('gemini-4-apex')).toBe('Gemini 4 Apex');
    expect(formatModelDisplayName('gemini-4-vision')).toBe('Gemini 4 Vision');
    expect(formatModelDisplayName('gemini-4-carbon')).toBe('Gemini 4 Carbon');
    expect(formatModelDisplayName('gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(formatModelDisplayName('gemini-4-argon')).toBe('Gemini 4 Argon');
    expect(formatModelDisplayName('gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen');
  });

  it('parses /image slash command while keeping default callers backward-compatible', () => {
    const parsed = parseComposerSlashModes('/image A ceramic cup on warm oak wood', {
      executionMode: 'plan_only',
      permissionProfile: 'ask_every_time',
      goalMode: false,
      boostMode: false,
      teamworkMode: false,
      swarmMode: false,
      councilMode: false,
      nightshiftMode: false,
      browserMode: false,
      computerMode: false,
      autoVerify: false,
    });
    expect(parsed.imageMode).toBe(true);
    expect(parsed.executionMode).toBe('execute');
    expect(parsed.matchedTokens).toContain('/image');
    expect(parsed.cleanedPrompt).toBe('A ceramic cup on warm oak wood');
  });

  it('attaches bearer token query parameters for runtime /api/images URLs only', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok_secret_1' });
    expect(client.resolveImageUrl('/api/images/cup.png')).toBe(
      'http://127.0.0.1:43111/api/images/cup.png?token=tok_secret_1',
    );
    expect(client.resolveImageUrl('/api/images/cup.png?v=2')).toBe(
      'http://127.0.0.1:43111/api/images/cup.png?v=2&token=tok_secret_1',
    );
    expect(client.resolveImageUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(client.resolveImageUrl('https://img-gen-api-5r9w.onrender.com/images/a.png')).toBe(
      'https://img-gen-api-5r9w.onrender.com/images/a.png',
    );
  });

  it('renders generating dot-matrix canvas, completed gallery, and failed retry card', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok1' });
    const genJob: ActiveImageGenerationJob = {
      id: 'job_1',
      prompt: 'Minimal ceramic cup',
      n: 1,
      model: 'gemini-web-image',
      status: 'generating',
      startedAtMs: Date.now() - 3000,
    };
    const generatingHtml = renderToStaticMarkup(
      React.createElement(ImageGenerationCard, {
        job: genJob,
        resolveUrl: (u) => client.resolveImageUrl(u),
      }),
    );
    expect(generatingHtml).toContain('Creating image');
    expect(generatingHtml).toContain('data-testid="image-gen-canvas"');
    expect(generatingHtml).toContain('data-testid="image-gen-percent"');
    expect(generatingHtml).toContain('%');

    const imgItem: GeneratedImageItem = {
      id: 'img_1',
      filename: 'cup.png',
      mime_type: 'image/png',
      url: '/api/images/cup.png',
      local_path: 'C:/tmp/cup.png',
      prompt: 'Minimal ceramic cup',
      model: 'gemini-web-image',
      size_bytes: 24576,
      created_at: new Date().toISOString(),
    };
    const completedHtml = renderToStaticMarkup(
      React.createElement(ImageGenerationCard, {
        images: [imgItem],
        resolveUrl: (u) => client.resolveImageUrl(u),
        onRegenerate: () => {},
        onSaveToProject: async () => 'assets/cup.png',
        workspaceRoot: 'C:/repo',
      }),
    );
    expect(completedHtml).toContain('Generated image');
    expect(completedHtml).toContain('http://127.0.0.1:43111/api/images/cup.png?token=tok1');
    expect(completedHtml).toContain('Download');
    expect(completedHtml).toContain('Copy');
    expect(completedHtml).toContain('Save to Project');
    expect(completedHtml).toContain('Regenerate');

    const failedHtml = renderToStaticMarkup(
      React.createElement(ImageGenerationCard, {
        job: { ...genJob, status: 'failed', error: 'Upstream quota exceeded' },
        resolveUrl: (u) => client.resolveImageUrl(u),
        onRegenerate: () => {},
      }),
    );
    expect(failedHtml).toContain('Image generation failed');
    expect(failedHtml).toContain('Upstream quota exceeded');
    expect(failedHtml).toContain('Retry');
  });

  it('renders dedicated image_generation ApprovalCard and ModelsStudioView Nano Banana card', () => {
    const apprHtml = renderToStaticMarkup(
      React.createElement(ApprovalCard, {
        approval: {
          id: 'appr_img_1',
          run_id: 'r_img_1',
          tool_call_id: 'tc_img_1',
          bot_name: 'Gemini',
          goal: 'Create minimalist product render',
          workspace_root: 'C:/repo',
          tool_name: 'generate_image',
          approval_kind: 'image_generation',
          files: [],
          diff_preview: null,
          command_preview: 'generate_image(prompt="Minimal ceramic cup", n=1)',
          external_target: 'Nano Banana (gemini-web-image)',
          estimated_cost_usd: 0,
          approval_hash: 'deadbeef1234567890',
          stale: false,
          status: 'pending',
        },
        onDecide: () => {},
      }),
    );
    expect(apprHtml).toContain('Confirm Image Generation');
    expect(apprHtml).toContain('Nano Banana');

    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const models: ModelMetadata[] = [
      'gemini-4-ultra',
      'gemini-4-apex',
      'gemini-4-vision',
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
    ].map((id) => ({
      id,
      provider_id: 'gemini_studio',
      name: formatModelDisplayName(id),
      input_modalities: id === 'gemini-4-vision' || id === 'gemini-4-hydrogen' ? ['text', 'image'] : ['text'],
      output_modalities: ['text'],
      context_length: id === 'gemini-4-ultra' ? 1_000_000 : 131_072,
      max_output_tokens: 16384,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: true,
      prompt_price_per_m: null,
      completion_price_per_m: null,
      source_note: 'Built-in Gemini 4',
      last_checked_at: '',
      is_coding_candidate: id !== 'gemini-4-vision',
      historical_only: false,
    }));

    const modelsHtml = renderToStaticMarkup(
      React.createElement(ModelsStudioView, {
        client,
        providers: [],
        models,
        selectedProviderId: 'gemini_studio',
        selectedModelId: 'gemini-4-ultra',
        modelPrefs: {},
        onSaveModelPref: async () => {},
        onSelectModel: () => {},
        onReload: async () => {},
      }),
    );
    expect(modelsHtml).toContain('Gemini 4 Vision');
    expect(modelsHtml).toContain('Gemini 4 Apex');
    expect(modelsHtml).toContain('Nano Banana Image Engine');
  });
});
