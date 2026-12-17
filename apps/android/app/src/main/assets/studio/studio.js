(function () {
  const native = typeof window.GeminiMinisNative === 'object' && window.GeminiMinisNative !== null
    ? window.GeminiMinisNative
    : null;

  const I18N = {
    en: {
      newChat: 'New Chat',
      myMinis: 'MY MINIS',
      navChat: 'Chat',
      navPcQr: 'PC & QR',
      navModels: 'Models',
      navPhone: 'Phone',
      navSettings: 'Settings & Languages',
      chats: 'Chats',
      active: 'Active',
      archived: 'Archived',
      live: 'Live',
      heroHeading: 'What are we building?',
      heroSub: 'Control this Android phone, run Windows PC Skydive tasks over 1ms Wi-Fi QR Mesh, or chat with full AI models.',
      qrPairHeading: 'Instant QR PC Pairing',
      qrPairSub: 'Point camera at Desktop Studio -> Phone -> Pair via QR. Links 1ms Wi-Fi LAN, Cloud Relay & AI keys.',
      scanDesktopQr: 'Scan Desktop QR Code',
      pairedPcs: 'Paired Windows PCs',
      modelsHeading: 'AI Provider, Model & Thinking',
      phoneControlsHeading: 'Phone Hardware & Accessibility',
      settingsHeading: 'Studio Preferences',
      voiceTitle: 'Full-Duplex Live Voice',
      langLabel: 'Language',
      snowLabel: 'Winter Frost Snowfall',
      autoSpeakLabel: 'Auto-Speak Live Voice Replies',
      connectBtn: 'Connect',
      refreshBtn: 'Refresh',
      saveModelsBtn: 'Save Provider & Keys',
      torchBtn: 'Flashlight',
      permsBtn: 'Grant Permissions',
      a11yBtn: 'Accessibility Settings',
      notifBtn: 'Notification Access',
      rotatePinBtn: 'Rotate LAN PIN',
      eStopBtn: 'Emergency Stop',
      voiceStart: 'Start Listening',
      voiceClose: 'Close',
      createMiniTitle: 'Create New Gemini Mini',
      createMiniSave: 'Create Mini',
      cancelBtn: 'Cancel',
    },
    uz: {
      newChat: 'Yangi Chat',
      myMinis: 'MENING MINILARIM',
      navChat: 'Chat',
      navPcQr: 'PC va QR',
      navModels: 'Modellar',
      navPhone: 'Telefon',
      navSettings: 'Sozlamalar va Til',
      chats: 'Chatlar',
      active: 'Faol',
      archived: 'Arxiv',
      live: 'Jonli',
      heroHeading: 'Bugun nima quramiz?',
      heroSub: 'Android telefonni boshqaring, 1ms Wi-Fi QR Mesh orqali Windows PC Skydive ishlarini bajaring yoki AI bilan suhbatlashing.',
      qrPairHeading: 'Tezkor QR bilan PC ulash',
      qrPairSub: 'Kamerani Desktop Studio -> Telefon -> QR orqali ulash ga qarating. Wi-Fi LAN, Cloud Relay va AI kalitlari avtomatik ulanadi.',
      scanDesktopQr: 'Desktop QR Skanerlash',
      pairedPcs: 'Ulangan Windows PClar',
      modelsHeading: 'AI Provayder, Model va Fikrlash',
      phoneControlsHeading: 'Telefon Boshqaruvi va Ruxsatlar',
      settingsHeading: 'Ilova Sozlamalari',
      voiceTitle: 'Jonli Ovozli Suhbat',
      langLabel: 'Til',
      snowLabel: 'Qishki qor animatsiyasi',
      autoSpeakLabel: 'Jonli ovoz javoblarini o‘qish',
      connectBtn: 'Ulash',
      refreshBtn: 'Yangilash',
      saveModelsBtn: 'Provayder va kalitlarni saqlash',
      torchBtn: 'Fonarik',
      permsBtn: 'Ruxsatlar berish',
      a11yBtn: 'Maxsus imkoniyatlar',
      notifBtn: 'Bildirishnoma ruxsati',
      rotatePinBtn: 'LAN PIN yangilash',
      eStopBtn: 'Favqulodda to‘xtatish',
      voiceStart: 'Tinglashni boshlash',
      voiceClose: 'Yopish',
      createMiniTitle: 'Yangi Gemini Mini yaratish',
      createMiniSave: 'Mini yaratish',
      cancelBtn: 'Bekor qilish',
    },
    ru: {
      newChat: 'Новый чат',
      myMinis: 'МОИ МИНИ',
      navChat: 'Чат',
      navPcQr: 'ПК и QR',
      navModels: 'Модели',
      navPhone: 'Телефон',
      navSettings: 'Настройки и язык',
      chats: 'Чаты',
      active: 'Активные',
      archived: 'Архив',
      live: 'Голос',
      heroHeading: 'Что создадим?',
      heroSub: 'Управляйте смартфоном, запускайте Skydive-задачи на Windows ПК через 1ms Wi-Fi QR Mesh и общайтесь с моделями ИИ.',
      qrPairHeading: 'Мгновенное QR-подключение к ПК',
      qrPairSub: 'Наведите камеру на QR в Desktop Studio -> Телефон -> Подключить по QR.',
      scanDesktopQr: 'Сканировать QR ПК',
      pairedPcs: 'Подключенные ПК',
      modelsHeading: 'Провайдер, модель и мышление',
      phoneControlsHeading: 'Управление телефоном и права',
      settingsHeading: 'Настройки студии',
      voiceTitle: 'Живой голосовой диалог',
      langLabel: 'Язык',
      snowLabel: 'Зимний снегопад',
      autoSpeakLabel: 'Озвучивать голосовые ответы',
      connectBtn: 'Подключить',
      refreshBtn: 'Обновить',
      saveModelsBtn: 'Сохранить ключи и провайдера',
      torchBtn: 'Фонарик',
      permsBtn: 'Выдать права',
      a11yBtn: 'Спец. возможности',
      notifBtn: 'Доступ к уведомлениям',
      rotatePinBtn: 'Сменить LAN PIN',
      eStopBtn: 'Аварийная остановка',
      voiceStart: 'Начать слушать',
      voiceClose: 'Закрыть',
      createMiniTitle: 'Создать новый Gemini Mini',
      createMiniSave: 'Создать Mini',
      cancelBtn: 'Отмена',
    },
  };

  function miniSvg(shape, size) {
    const s = size || 28;
    if (shape === 'spark') {
      return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 32 32" fill="none">' +
        '<defs><linearGradient id="spG" x1="0" y1="0" x2="32" y2="32"><stop offset="0%" stop-color="#4285F4"/><stop offset="45%" stop-color="#00F0FF"/><stop offset="75%" stop-color="#8B5CF6"/><stop offset="100%" stop-color="#F59E0B"/></linearGradient></defs>' +
        '<path d="M16 2C16.8 10.6 21.4 15.2 30 16C21.4 16.8 16.8 21.4 16 30C15.2 21.4 10.6 16.8 2 16C10.6 15.2 15.2 10.6 16 2Z" fill="url(#spG)"/></svg>';
    }
    if (shape === 'star') {
      return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 32 32"><polygon points="16,2 20,11 30,12 22,19 25,29 16,24 7,29 10,19 2,12 12,11" fill="#FDE047"/><circle cx="13" cy="14" r="1.4" fill="#090A0F"/><circle cx="19" cy="14" r="1.4" fill="#090A0F"/></svg>';
    }
    if (shape === 'cat') {
      return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 32 32"><path d="M6 9l5 4h10l5-4v13a6 6 0 0 1-6 6H12a6 6 0 0 1-6-6V9z" fill="#F472B6"/><circle cx="12.5" cy="17" r="1.5" fill="#090A0F"/><circle cx="19.5" cy="17" r="1.5" fill="#090A0F"/></svg>';
    }
    if (shape === 'gear') {
      return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 32 32"><circle cx="16" cy="16" r="11" fill="#34D399"/><circle cx="13" cy="15" r="1.5" fill="#090A0F"/><circle cx="19" cy="15" r="1.5" fill="#090A0F"/></svg>';
    }
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 32 32"><rect x="5" y="5" width="22" height="22" rx="10" fill="#60A5FA"/><circle cx="12.5" cy="15" r="1.5" fill="#090A0F"/><circle cx="19.5" cy="15" r="1.5" fill="#090A0F"/></svg>';
  }

  let state = {
    version: '1.4.5',
    phone: { battery_pct: 92, charging: false, torch_on: false, accessibility_enabled: false, model: 'Android Phone', local_ip: '192.168.1.42' },
    pin: '482910',
    emergency_stopped: false,
    conversations: [{ id: 'preview_conv_1', title: 'New Chat', bot_id: 'direct_model', target_mode: 'auto' }],
    archived_conversations: [],
    active_conversation_id: 'preview_conv_1',
    messages: [],
    bots: [
      { id: 'direct_model', name: 'Spark', avatar_shape: 'spark', model_id: 'gemini-4-kripton' },
      { id: 'mini_phone', name: 'Phone Pilot', avatar_shape: 'blob', model_id: 'gemini-4-kripton' },
      { id: 'mini_skydive', name: 'PC Skydive', avatar_shape: 'star', model_id: 'gemini-4-kripton' },
      { id: 'mini_coder', name: 'Coder', avatar_shape: 'gear', model_id: 'gemini-4-carbon' },
      { id: 'mini_planner', name: 'Planner', avatar_shape: 'cat', model_id: 'gemini-4-neon' },
    ],
    desktops: [],
    default_provider: 'gemini_studio',
    default_model: 'gemini-4-kripton',
    reasoning_effort: 'medium',
    keys_configured: { nvidia_nim: false, openrouter: false, gemini: false, cloud_jwt: false },
    locale: 'en',
    snow_enabled: true,
    auto_speak: true,
  };

  let activeView = 'chat';
  let activeBotId = 'direct_model';
  let showArchived = false;
  let showAllMinis = false;
  let isRunning = false;
  let streamingBubbleEl = null;
  let streamingText = '';
  let streamingTools = [];
  const activeModes = new Set();

  function loadInitial() {
    if (native) {
      try {
        const parsed = JSON.parse(native.getBootstrapState());
        if (parsed && parsed.ok) state = parsed;
      } catch (_e) {}
    }
    const activeConv = state.conversations.find((c) => c.id === state.active_conversation_id);
    if (activeConv && activeConv.bot_id) activeBotId = activeConv.bot_id;
    applyLocale(state.locale);
    syncSettingsInputs();
    renderAll();
  }

  function applyLocale(lang) {
    state.locale = I18N[lang] ? lang : 'en';
    const dict = I18N[state.locale];
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (dict[k]) el.textContent = dict[k];
    });
    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-lang') === state.locale);
    });
  }

  function renderAll() {
    document.getElementById('drawer-spark-logo').innerHTML = miniSvg('spark', 22);
    document.getElementById('brand-version-label').textContent = 'Android Studio v' + (state.version || '1.4.5');
    renderMinisList();
    renderConversations();
    renderTopbar();
    renderMessages();
    renderDesktops();
    renderPhoneControls();
    updateHeroBadge();
  }

  function renderTopbar() {
    const bot = state.bots.find((b) => b.id === activeBotId) || state.bots[0];
    document.getElementById('topbar-mini-avatar').innerHTML = miniSvg(bot ? bot.avatar_shape : 'spark', 18);
    document.getElementById('topbar-mini-name').textContent = bot ? bot.name : 'Spark';
    const livePc = (state.desktops || []).find((d) => d.transport && d.transport !== 'offline');
    const batt = state.phone && state.phone.battery_pct != null ? state.phone.battery_pct + '%' : '--%';
    const pcTxt = livePc ? livePc.name + ' (' + (livePc.transport === 'wifi_lan' ? 'Wi-Fi LAN' : 'Cloud') + ')' : 'No PC Paired';
    document.getElementById('topbar-status-line').textContent = batt + ' · ' + pcTxt;
  }

  function renderMinisList() {
    const listEl = document.getElementById('minis-list');
    const toggleBtn = document.getElementById('toggle-all-minis-btn');
    const visibleCount = showAllMinis ? state.bots.length : 3;
    const shown = state.bots.slice(0, visibleCount);
    listEl.innerHTML = '';
    shown.forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-item' + (b.id === activeBotId ? ' active' : '');
      btn.innerHTML = miniSvg(b.avatar_shape, 20) + '<span>' + escapeHtml(b.name) + '</span>';
      btn.onclick = () => {
        activeBotId = b.id;
        closeDrawer();
        switchView('chat');
        renderAll();
      };
      listEl.appendChild(btn);
    });
    if (state.bots.length > 3) {
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = showAllMinis ? 'Hide extra Minis' : 'Show all Minis (+' + (state.bots.length - 3) + ')';
    } else {
      toggleBtn.classList.add('hidden');
    }
  }

  function renderConversations() {
    const list = showArchived ? state.archived_conversations : state.conversations;
    const el = document.getElementById('conversations-list');
    el.innerHTML = '';
    if (!list || list.length === 0) {
      el.innerHTML = '<div class="muted" style="padding:8px;">No chats yet</div>';
      return;
    }
    list.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'conv-row' + (c.id === state.active_conversation_id ? ' active' : '');
      const span = document.createElement('span');
      span.className = 'conv-title';
      span.textContent = c.title || 'New Chat';
      span.onclick = () => {
        state.active_conversation_id = c.id;
        if (c.bot_id) activeBotId = c.bot_id;
        if (native) {
          try {
            const loaded = JSON.parse(native.loadMessages(c.id));
            if (loaded && loaded.messages) state.messages = loaded.messages;
          } catch (_e) {}
        }
        closeDrawer();
        switchView('chat');
        renderAll();
      };
      const archBtn = document.createElement('button');
      archBtn.type = 'button';
      archBtn.className = 'micro-btn';
      archBtn.textContent = showArchived ? '↩' : '×';
      archBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (native) {
          const res = JSON.parse(native.archiveConversation(c.id, !showArchived));
          state.conversations = res.conversations || [];
          state.archived_conversations = res.archived_conversations || [];
          renderConversations();
        }
      };
      row.appendChild(span);
      row.appendChild(archBtn);
      el.appendChild(row);
    });
  }

  function renderMessages() {
    const hero = document.getElementById('hero-empty');
    const container = document.getElementById('messages-container');
    const hasMsgs = state.messages && state.messages.length > 0;
    hero.classList.toggle('hidden', hasMsgs);
    container.innerHTML = '';
    const bot = state.bots.find((b) => b.id === activeBotId) || state.bots[0];
    document.getElementById('hero-pet-stage').innerHTML = miniSvg(bot ? bot.avatar_shape : 'spark', 46);

    (state.messages || []).forEach((m) => {
      container.appendChild(buildMessageBubble(m.role, m.content, m.tools, m.screenshot_data_url, m.bot_name));
    });
    if (hasMsgs) {
      const scroller = document.getElementById('chat-scroll');
      scroller.scrollTop = scroller.scrollHeight;
    }
  }

  function buildMessageBubble(role, content, tools, shotUrl, botName) {
    const div = document.createElement('div');
    div.className = 'msg-bubble ' + role;
    if (role === 'assistant') {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = botName || 'Spark';
      div.appendChild(meta);
    }
    if (tools && tools.length) {
      const tp = document.createElement('div');
      tp.className = 'tool-pills';
      tools.forEach((t) => {
        const s = document.createElement('span');
        s.className = 'tool-pill';
        s.textContent = t;
        tp.appendChild(s);
      });
      div.appendChild(tp);
    }
    const body = document.createElement('div');
    body.className = 'msg-content';
    body.textContent = content || '';
    div.appendChild(body);
    if (shotUrl) {
      const img = document.createElement('img');
      img.className = 'msg-shot';
      img.src = shotUrl;
      img.alt = 'Live Screen Capture';
      div.appendChild(img);
    }
    return div;
  }

  function renderDesktops() {
    const el = document.getElementById('desktops-list');
    el.innerHTML = '';
    const live = (state.desktops || []).filter((d) => d.transport !== 'offline');
    if (live.length === 0) {
      el.innerHTML = '<div class="glass-card muted">No Windows PC currently paired or online. Tap Scan Desktop QR Code above to pair in 1 second.</div>';
      return;
    }
    live.forEach((pc) => {
      const card = document.createElement('div');
      card.className = 'glass-card';
      const badgeCls = pc.transport === 'wifi_lan' ? 'ok' : 'blue';
      const badgeLabel = pc.transport === 'wifi_lan' ? 'Wi-Fi LAN (1ms)' : 'Cloud Relay';
      card.innerHTML =
        '<div class="card-title-row"><strong>' + escapeHtml(pc.name) + '</strong><span class="badge ' + badgeCls + '">' + badgeLabel + '</span></div>' +
        '<div class="muted" style="margin:6px 0;">Window: ' + escapeHtml(pc.active_window || 'Desktop Ready') + '</div>' +
        '<div class="inline-row">' +
        '<button type="button" class="mini-pill pc-act-status">Status</button>' +
        '<button type="button" class="mini-pill pc-act-screen">Live PC Screen</button>' +
        '<button type="button" class="mini-pill pc-act-forget">Forget</button>' +
        '</div>';
      card.querySelector('.pc-act-status').onclick = () => native && native.checkPcStatus(pc.id);
      card.querySelector('.pc-act-screen').onclick = () => native && native.capturePcScreen(pc.id);
      card.querySelector('.pc-act-forget').onclick = () => {
        if (native) {
          const r = JSON.parse(native.forgetPc(pc.id));
          state.desktops = r.desktops || [];
          renderDesktops();
          renderTopbar();
        }
      };
      el.appendChild(card);
    });
  }

  function renderPhoneControls() {
    const grid = document.getElementById('phone-telemetry-grid');
    const p = state.phone || {};
    grid.innerHTML = [
      ['Battery', (p.battery_pct != null ? p.battery_pct + '%' : '--%') + (p.charging ? ' (Charging)' : '')],
      ['Accessibility', p.accessibility_enabled ? 'Enabled' : 'Disabled'],
      ['Flashlight', p.torch_on ? 'ON' : 'OFF'],
      ['Wi-Fi IP', p.local_ip || 'Disconnected'],
    ].map(([k, v]) => '<div class="tele-box"><div class="tele-k">' + k + '</div><div class="tele-v">' + escapeHtml(v) + '</div></div>').join('');
    document.getElementById('phone-lan-fallback-note').textContent =
      'Advanced Manual PIN: ' + (state.pin || '------') + ' · Emergency Stop: ' + (state.emergency_stopped ? 'PAUSED' : 'ACTIVE');
  }

  function updateHeroBadge() {
    const bot = state.bots.find((b) => b.id === activeBotId) || state.bots[0];
    document.getElementById('hero-model-badge').textContent = (bot ? bot.name : 'Direct AI') + ' · ' + state.default_model;
    document.getElementById('composer-model-label').textContent = state.default_model;
  }

  function syncSettingsInputs() {
    document.getElementById('settings-provider').value = state.default_provider || 'gemini_studio';
    document.getElementById('settings-model').value = state.default_model || 'gemini-4-kripton';
    document.getElementById('settings-effort').value = state.reasoning_effort || 'medium';
    document.getElementById('toggle-snow').checked = state.snow_enabled !== false;
    document.getElementById('toggle-autospeak').checked = state.auto_speak !== false;
    const kc = state.keys_configured || {};
    document.getElementById('key-badge-nim').textContent = kc.nvidia_nim ? 'Saved' : '';
    document.getElementById('key-badge-or').textContent = kc.openrouter ? 'Saved' : '';
    document.getElementById('key-badge-gem').textContent = kc.gemini ? 'Saved' : '';
    document.getElementById('key-badge-jwt').textContent = kc.cloud_jwt ? 'Connected' : '';
  }

  function switchView(view) {
    activeView = view;
    document.querySelectorAll('.view-pane').forEach((p) => p.classList.remove('active'));
    const target = document.getElementById('view-' + view);
    if (target) target.classList.add('active');
    document.querySelectorAll('.nav-tile').forEach((t) => t.classList.toggle('active', t.getAttribute('data-view') === view));
  }

  function openDrawer() {
    document.getElementById('studio-drawer').classList.add('open');
    document.getElementById('drawer-backdrop').classList.remove('hidden');
  }

  function closeDrawer() {
    document.getElementById('studio-drawer').classList.remove('open');
    document.getElementById('drawer-backdrop').classList.add('hidden');
  }

  function triggerSend(overrideText) {
    if (isRunning) {
      native && native.abortActiveRun();
      setRunning(false);
      return;
    }
    const input = document.getElementById('composer-input');
    const txt = (overrideText != null ? overrideText : input.value).trim();
    if (!txt) return;
    if (overrideText == null) input.value = '';

    const targetMode = document.getElementById('target-select').value;
    const flags = {
      goal: activeModes.has('goal'),
      boost: activeModes.has('boost'),
      teamwork: activeModes.has('teamwork'),
      council: activeModes.has('council'),
    };
    state.messages.push({ role: 'user', content: txt });
    renderMessages();

    if (native) {
      setRunning(true);
      streamingText = '';
      streamingTools = [];
      native.sendMessage(state.active_conversation_id, txt, activeBotId, targetMode, JSON.stringify(flags));
    } else {
      // Preview mode demo response when opened outside Android APK
      state.messages.push({
        role: 'assistant',
        bot_name: 'Spark',
        tools: targetMode === 'pc' ? ['pc_skydive_run'] : ['phone_status'],
        content: 'Studio preview ready. On Android device, this executes across your local Phone tools and paired Windows PC over 1ms Wi-Fi QR Mesh.',
      });
      renderMessages();
    }
  }

  function setRunning(running) {
    isRunning = running;
    const btn = document.getElementById('composer-send-btn');
    btn.classList.toggle('running', running);
  }

  window.__onNativeEvent = function (type, payload) {
    payload = payload || {};
    if (type === 'phone_status_updated') {
      state.phone = payload;
      renderTopbar();
      renderPhoneControls();
    } else if (type === 'desktop_paired' || type === 'desktops_updated') {
      state.desktops = payload.desktops || [];
      renderTopbar();
      renderDesktops();
    } else if (type === 'pc_screen_result' || type === 'pc_status_result') {
      const card = document.getElementById('pc-screen-preview-card');
      card.classList.remove('hidden');
      document.getElementById('pc-screen-title').textContent = payload.active_window || 'Windows PC Status';
      if (payload.screenshot_data_url) {
        const img = document.getElementById('pc-screen-img');
        img.src = payload.screenshot_data_url;
        img.classList.remove('hidden');
      }
      document.getElementById('pc-quick-reply').textContent = payload.ok ? ('Transport: ' + (payload.transport || 'ok')) : (payload.error || 'Error');
    } else if (type === 'turn_started') {
      streamingText = '';
      streamingTools = [];
      const container = document.getElementById('messages-container');
      document.getElementById('hero-empty').classList.add('hidden');
      streamingBubbleEl = buildMessageBubble('assistant', 'Thinking...', [], null, payload.bot_name || 'Spark');
      container.appendChild(streamingBubbleEl);
    } else if (type === 'token_delta') {
      streamingText += payload.delta || '';
      if (streamingBubbleEl) {
        streamingBubbleEl.querySelector('.msg-content').textContent = streamingText;
        const sc = document.getElementById('chat-scroll');
        sc.scrollTop = sc.scrollHeight;
      }
    } else if (type === 'tool_started') {
      if (payload.tool) streamingTools.push(payload.tool);
    } else if (type === 'screenshot_captured') {
      if (streamingBubbleEl && payload.screenshot_data_url) {
        let img = streamingBubbleEl.querySelector('.msg-shot');
        if (!img) {
          img = document.createElement('img');
          img.className = 'msg-shot';
          streamingBubbleEl.appendChild(img);
        }
        img.src = payload.screenshot_data_url;
      }
    } else if (type === 'turn_completed') {
      setRunning(false);
      streamingBubbleEl = null;
      if (native) {
        try {
          const loaded = JSON.parse(native.loadMessages(state.active_conversation_id));
          if (loaded && loaded.messages) state.messages = loaded.messages;
        } catch (_e) {}
      }
      renderMessages();
      if (state.auto_speak && payload.content && document.getElementById('voice-sheet').classList.contains('hidden') === false) {
        native && native.speakText(payload.content);
      }
    } else if (type === 'turn_error') {
      setRunning(false);
      streamingBubbleEl = null;
      state.messages.push({ role: 'assistant', bot_name: 'Studio', content: 'Error: ' + (payload.error || 'Failed') });
      renderMessages();
    } else if (type === 'voice_state') {
      document.getElementById('voice-status-text').textContent = payload.status || 'Voice active';
    } else if (type === 'voice_partial') {
      document.getElementById('voice-partial-text').textContent = payload.text || '';
    } else if (type === 'voice_transcript') {
      document.getElementById('voice-partial-text').textContent = payload.text || '';
      if (payload.text) triggerSend(payload.text);
    } else if (type === 'hardware_back') {
      if (document.getElementById('studio-drawer').classList.contains('open')) {
        closeDrawer();
      } else if (activeView !== 'chat') {
        switchView('chat');
      }
    }
  };

  function bindEvents() {
    document.getElementById('menu-open-btn').onclick = openDrawer;
    document.getElementById('drawer-close-btn').onclick = closeDrawer;
    document.getElementById('drawer-backdrop').onclick = closeDrawer;

    document.querySelectorAll('.nav-tile').forEach((btn) => {
      btn.onclick = () => {
        switchView(btn.getAttribute('data-view'));
        closeDrawer();
      };
    });

    document.getElementById('toggle-all-minis-btn').onclick = () => {
      showAllMinis = !showAllMinis;
      renderMinisList();
    };

    document.getElementById('drawer-new-chat-btn').onclick = () => {
      if (native) {
        const res = JSON.parse(native.createConversation('New Chat', activeBotId, document.getElementById('target-select').value));
        if (res.conversation) {
          state.active_conversation_id = res.conversation.id;
          state.conversations.unshift(res.conversation);
          state.messages = [];
        }
      } else {
        state.messages = [];
      }
      closeDrawer();
      switchView('chat');
      renderAll();
    };

    document.getElementById('tab-active-chats').onclick = () => {
      showArchived = false;
      document.getElementById('tab-active-chats').classList.add('active');
      document.getElementById('tab-archived-chats').classList.remove('active');
      renderConversations();
    };
    document.getElementById('tab-archived-chats').onclick = () => {
      showArchived = true;
      document.getElementById('tab-archived-chats').classList.add('active');
      document.getElementById('tab-active-chats').classList.remove('active');
      renderConversations();
    };

    document.getElementById('topbar-qr-btn').onclick = () => {
      if (native) native.startQrScanner();
      else switchView('pc');
    };
    document.getElementById('scan-qr-btn').onclick = () => native && native.startQrScanner();
    document.getElementById('claim-manual-qr-btn').onclick = () => {
      const uri = document.getElementById('manual-qr-uri').value.trim();
      if (!uri || !native) return;
      const res = JSON.parse(native.pairQrUri(uri));
      if (res.ok) {
        state.desktops = res.desktops || [];
        document.getElementById('manual-qr-uri').value = '';
        renderDesktops();
        renderTopbar();
      }
    };
    document.getElementById('refresh-desktops-btn').onclick = () => native && native.refreshDesktops();
    document.getElementById('close-pc-screen-btn').onclick = () => {
      document.getElementById('pc-screen-preview-card').classList.add('hidden');
    };

    document.querySelectorAll('.mode-pill').forEach((p) => {
      p.onclick = () => {
        const m = p.getAttribute('data-mode');
        if (activeModes.has(m)) activeModes.delete(m);
        else activeModes.add(m);
        p.classList.toggle('active', activeModes.has(m));
      };
    });

    document.querySelectorAll('.quick-chip').forEach((chip) => {
      chip.onclick = () => triggerSend(chip.getAttribute('data-prompt'));
    });

    document.getElementById('composer-send-btn').onclick = () => triggerSend(null);
    document.getElementById('composer-model-btn').onclick = () => switchView('models');

    document.getElementById('save-models-btn').onclick = () => {
      const p = document.getElementById('settings-provider').value;
      const m = document.getElementById('settings-model').value;
      const e = document.getElementById('settings-effort').value;
      state.default_provider = p;
      state.default_model = m;
      state.reasoning_effort = e;
      if (native) {
        const res = JSON.parse(native.saveProviderSettings(p, m, e, JSON.stringify({
          nvidia_nim: document.getElementById('input-key-nim').value.trim(),
          openrouter: document.getElementById('input-key-or').value.trim(),
          gemini: document.getElementById('input-key-gem').value.trim(),
          cloud_jwt: document.getElementById('input-key-jwt').value.trim(),
        })));
        state.keys_configured = res.keys_configured || state.keys_configured;
        syncSettingsInputs();
      }
      updateHeroBadge();
      switchView('chat');
    };

    document.getElementById('btn-torch').onclick = () => native && native.toggleTorch();
    document.getElementById('btn-perms').onclick = () => native && native.requestPermissions();
    document.getElementById('btn-accessibility').onclick = () => native && native.openAccessibilitySettings();
    document.getElementById('btn-notifications').onclick = () => native && native.openNotificationSettings();
    document.getElementById('btn-rotate-pin').onclick = () => {
      if (native) {
        const r = JSON.parse(native.rotatePin());
        state.pin = r.pin || state.pin;
        renderPhoneControls();
      }
    };
    document.getElementById('btn-emergency-stop').onclick = () => {
      if (native) {
        const r = JSON.parse(native.toggleEmergencyStop());
        state.emergency_stopped = Boolean(r.emergency_stopped);
        renderPhoneControls();
      }
    };

    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.onclick = () => {
        const lang = btn.getAttribute('data-lang');
        applyLocale(lang);
        native && native.saveUiPrefs(state.locale, state.snow_enabled, state.auto_speak);
      };
    });
    document.getElementById('toggle-snow').onchange = (ev) => {
      state.snow_enabled = Boolean(ev.target.checked);
      native && native.saveUiPrefs(state.locale, state.snow_enabled, state.auto_speak);
    };
    document.getElementById('toggle-autospeak').onchange = (ev) => {
      state.auto_speak = Boolean(ev.target.checked);
      native && native.saveUiPrefs(state.locale, state.snow_enabled, state.auto_speak);
    };

    const openVoice = () => document.getElementById('voice-sheet').classList.remove('hidden');
    document.getElementById('topbar-voice-btn').onclick = openVoice;
    document.getElementById('composer-mic-btn').onclick = openVoice;
    document.getElementById('voice-start-btn').onclick = () => native && native.startVoiceListening();
    document.getElementById('voice-stop-btn').onclick = () => {
      native && native.stopVoiceListening();
      document.getElementById('voice-sheet').classList.add('hidden');
    };

    document.getElementById('open-create-mini-btn').onclick = () => document.getElementById('create-mini-modal').classList.remove('hidden');
    document.getElementById('cancel-new-mini-btn').onclick = () => document.getElementById('create-mini-modal').classList.add('hidden');
    document.getElementById('save-new-mini-btn').onclick = () => {
      const name = document.getElementById('new-mini-name').value.trim();
      const shape = document.getElementById('new-mini-shape').value;
      const prompt = document.getElementById('new-mini-prompt').value.trim();
      if (native) {
        const r = JSON.parse(native.createBot(name, shape, 'cyan_prism', prompt, state.default_model));
        if (r.bots) state.bots = r.bots;
        if (r.bot) activeBotId = r.bot.id;
      }
      document.getElementById('create-mini-modal').classList.add('hidden');
      renderAll();
    };
  }

  function startSnow() {
    const canvas = document.getElementById('snow-canvas');
    const ctx = canvas.getContext('2d');
    const flakes = Array.from({ length: 28 }, () => ({
      x: Math.random() * window.innerWidth,
      y: Math.random() * window.innerHeight,
      r: 1.1 + Math.random() * 2.1,
      s: 0.3 + Math.random() * 0.65,
    }));
    function resize() {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    }
    window.addEventListener('resize', resize);
    resize();
    function tick() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (state.snow_enabled) {
        ctx.fillStyle = 'rgba(226, 232, 240, 0.38)';
        for (const f of flakes) {
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
          ctx.fill();
          f.y += f.s;
          if (f.y > canvas.height + 6) {
            f.y = -6;
            f.x = Math.random() * canvas.width;
          }
        }
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  bindEvents();
  loadInitial();
  startSnow();
})();
