const EXTENSION_NAME = 'worldinfo-bridge';
const DEFAULT_SETTINGS = {
    wsUrl: 'ws://127.0.0.1:18765',
    token: '',
    autoConnect: true,
    reconnectIntervalMs: 3000,
};

let ws = null;
let reconnectTimer = null;
let worldInfoModule = null;
let lastLogText = 'Waiting to connect...';
let connectionState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected'

function getContext() {
    if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
        return SillyTavern.getContext();
    }
    throw new Error('SillyTavern.getContext() is not available.');
}

function getSettings() {
    const ctx = getContext();
    if (!ctx.extensionSettings[EXTENSION_NAME]) {
        ctx.extensionSettings[EXTENSION_NAME] = { ...DEFAULT_SETTINGS };
    }
    const settings = ctx.extensionSettings[EXTENSION_NAME];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[k] === undefined) {
            settings[k] = v;
        }
    }
    return settings;
}

function saveSettings() {
    const ctx = getContext();
    if (typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

async function ensureWorldInfoModule() {
    if (worldInfoModule) {
        return worldInfoModule;
    }
    const candidates = [
        '/scripts/world-info.js',
        '../../../world-info.js',
        '../../../../scripts/world-info.js',
    ];
    for (const path of candidates) {
        try {
            worldInfoModule = await import(path);
            return worldInfoModule;
        } catch {
            // Try next relative/absolute path
        }
    }
    return null;
}

async function fetchWorldInfoList() {
    const ctx = getContext();
    const mod = await ensureWorldInfoModule();

    if (Array.isArray(mod?.world_names)) {
        return [...mod.world_names];
    }
    if (Array.isArray(ctx.world_names)) {
        return [...ctx.world_names];
    }

    const res = await fetch('/api/worldinfo/list', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({}),
    });
    if (!res.ok) {
        throw new Error(`Failed to list worldbooks: HTTP ${res.status}`);
    }
    const data = await res.json();
    return Array.isArray(data) ? data : (data.world_names || []);
}

async function loadWorldBook(name) {
    const ctx = getContext();
    const mod = await ensureWorldInfoModule();
    const loader = ctx.loadWorldInfo || mod?.loadWorldInfo;

    if (typeof loader === 'function') {
        const data = await loader(name);
        if (!data || typeof data !== 'object') {
            throw new Error(`Worldbook "${name}" not found or failed to load.`);
        }
        return data;
    }

    const res = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ name }),
    });
    if (!res.ok) {
        throw new Error(`Failed to load worldbook "${name}": HTTP ${res.status}`);
    }
    return await res.json();
}

async function saveWorldBook(name, data) {
    const ctx = getContext();
    const mod = await ensureWorldInfoModule();
    const saver = ctx.saveWorldInfo || mod?.saveWorldInfo;

    if (typeof saver === 'function') {
        await saver(name, data, true);
    } else {
        const res = await fetch('/api/worldinfo/edit', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify({ name, data }),
        });
        if (!res.ok) {
            throw new Error(`Failed to save worldbook "${name}": HTTP ${res.status}`);
        }
    }

    refreshEditorIfOpen(name, data, mod);
}

function refreshEditorIfOpen(name, data, mod) {
    try {
        const editorSelect = document.getElementById('world_editor_select');
        const selectedOption = editorSelect?.selectedOptions?.[0]?.textContent?.trim();
        if (selectedOption === name && typeof mod?.reloadWorldInfoEditor === 'function') {
            mod.reloadWorldInfoEditor(name, data);
        } else if (typeof mod?.updateWorldInfoList === 'function') {
            mod.updateWorldInfoList();
        }
    } catch (err) {
        console.warn('[WorldInfo Bridge] UI refresh warning:', err);
    }
}

function buildDefaultEntry(uid, patch = {}) {
    return {
        uid,
        key: [],
        keysecondary: [],
        comment: '',
        content: '',
        constant: false,
        vectorized: false,
        selective: true,
        selectiveLogic: 0,
        addMemo: true,
        order: 100,
        position: 0,
        disable: false,
        ignoreBudget: false,
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
        probability: 100,
        useProbability: true,
        depth: 4,
        group: '',
        groupOverride: false,
        groupWeight: 100,
        scanDepth: null,
        caseSensitive: null,
        matchWholeWords: null,
        useGroupScoring: null,
        automationId: '',
        role: null,
        sticky: 0,
        cooldown: 0,
        delay: 0,
        displayIndex: uid,
        ...patch,
    };
}

function getNextUid(entries) {
    const keys = Object.keys(entries || {}).map((k) => Number(k)).filter(Number.isFinite);
    return keys.length > 0 ? Math.max(...keys) + 1 : 0;
}

async function getBindingsInfo() {
    const ctx = getContext();
    const mod = await ensureWorldInfoModule();
    const globalSelected = Array.isArray(mod?.selected_world_info)
        ? [...mod.selected_world_info]
        : (Array.isArray(ctx.selected_world_info) ? [...ctx.selected_world_info] : []);

    const currentChar = ctx.characters?.[ctx.characterId];
    const characterWorld = currentChar?.data?.extensions?.world || null;
    const chatWorld = ctx.chatMetadata?.world_info || null;

    return {
        global_selected: globalSelected,
        character_name: currentChar?.name || null,
        character_world: characterWorld,
        chat_world: chatWorld,
        has_tauritavern_host: Boolean(window.__TAURITAVERN__),
    };
}

async function handleRpcMethod(method, params = {}) {
    switch (method) {
        case 'ping': {
            return {
                ok: true,
                host: window.__TAURITAVERN__ ? 'TauriTavern' : 'SillyTavern',
                timestamp: Date.now(),
            };
        }

        case 'list_worldbooks': {
            const worldNames = await fetchWorldInfoList();
            const bindings = await getBindingsInfo();
            return { world_names: worldNames, bindings };
        }

        case 'get_worldbook': {
            const { name, include_disabled = true } = params;
            if (!name) throw new Error('Parameter "name" is required.');
            const data = await loadWorldBook(name);
            const entries = data.entries || {};
            if (include_disabled) {
                return { name, data };
            }
            const filtered = {};
            for (const [uid, entry] of Object.entries(entries)) {
                if (!entry?.disable) filtered[uid] = entry;
            }
            return { name, data: { ...data, entries: filtered } };
        }

        case 'search_entries': {
            const { name, query = '', enabled_only = false } = params;
            if (!name) throw new Error('Parameter "name" is required.');
            const data = await loadWorldBook(name);
            const q = String(query).toLowerCase();
            const matches = [];
            for (const [uid, entry] of Object.entries(data.entries || {})) {
                if (enabled_only && entry?.disable) continue;
                const haystack = [
                    entry?.comment || '',
                    ...(Array.isArray(entry?.key) ? entry.key : []),
                    ...(Array.isArray(entry?.keysecondary) ? entry.keysecondary : []),
                    entry?.content || '',
                ].join('\n').toLowerCase();
                if (!q || haystack.includes(q)) {
                    matches.push({ uid: entry?.uid ?? Number(uid), entry });
                }
            }
            return { name, count: matches.length, matches };
        }

        case 'upsert_entry': {
            const { name, uid, patch } = params;
            if (!name) throw new Error('Parameter "name" is required.');
            if (!patch || typeof patch !== 'object') throw new Error('Parameter "patch" must be an object.');

            const data = await loadWorldBook(name);
            if (!data.entries || typeof data.entries !== 'object') {
                data.entries = {};
            }

            let targetUid = uid;
            let action = 'updated';
            if (targetUid === undefined || targetUid === null || !data.entries[String(targetUid)]) {
                targetUid = targetUid ?? getNextUid(data.entries);
                data.entries[String(targetUid)] = buildDefaultEntry(targetUid, patch);
                action = 'created';
            } else {
                data.entries[String(targetUid)] = {
                    ...data.entries[String(targetUid)],
                    ...patch,
                    uid: Number(targetUid),
                };
            }

            await saveWorldBook(name, data);
            setLog(`${action} entry #${targetUid} in "${name}"`);
            return {
                name,
                action,
                uid: Number(targetUid),
                entry: data.entries[String(targetUid)],
            };
        }

        case 'delete_entry': {
            const { name, uid } = params;
            if (!name) throw new Error('Parameter "name" is required.');
            if (uid === undefined || uid === null) throw new Error('Parameter "uid" is required.');

            const data = await loadWorldBook(name);
            const key = String(uid);
            if (!data.entries || !data.entries[key]) {
                throw new Error(`Entry uid=${uid} not found in "${name}".`);
            }
            const removed = data.entries[key];
            delete data.entries[key];
            await saveWorldBook(name, data);
            setLog(`deleted entry #${uid} from "${name}"`);
            return { name, deleted_uid: Number(uid), comment: removed?.comment || '' };
        }

        case 'get_last_activations': {
            const api = window.__TAURITAVERN__?.api?.worldInfo;
            if (api && typeof api.getLastActivation === 'function') {
                const batch = await api.getLastActivation();
                return { supported: true, activation: batch };
            }
            return {
                supported: false,
                message: 'window.__TAURITAVERN__.api.worldInfo.getLastActivation is not available in this host.',
            };
        }

        default:
            throw new Error(`Unknown RPC method: ${method}`);
    }
}

function setStatus(state, logMsg) {
    connectionState = state;
    if (logMsg) {
        lastLogText = logMsg;
    }
    updatePanelUI();
}

function setLog(msg) {
    lastLogText = `[${new Date().toLocaleTimeString()}] ${msg}`;
    updatePanelUI();
}

function updatePanelUI() {
    const badge = document.getElementById('wi-bridge-status-badge');
    const logEl = document.getElementById('wi-bridge-log');
    if (badge) {
        badge.className = `wi-bridge-badge ${connectionState}`;
        badge.textContent = connectionState === 'connected'
            ? 'Connected'
            : (connectionState === 'connecting' ? 'Connecting...' : 'Disconnected');
    }
    if (logEl) {
        logEl.textContent = lastLogText;
    }
}

function scheduleReconnect() {
    const settings = getSettings();
    if (!settings.autoConnect) return;
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectWebSocket();
    }, settings.reconnectIntervalMs || 3000);
}

function disconnectWebSocket() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (ws) {
        try {
            ws.onclose = null;
            ws.close();
        } catch {
            // ignore
        }
        ws = null;
    }
    setStatus('disconnected', 'Disconnected.');
}

function connectWebSocket() {
    const settings = getSettings();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
    }

    let url = settings.wsUrl.trim();
    if (settings.token) {
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}token=${encodeURIComponent(settings.token)}`;
    }

    setStatus('connecting', `Connecting to ${settings.wsUrl}...`);
    try {
        ws = new WebSocket(url);
    } catch (err) {
        setStatus('disconnected', `WebSocket error: ${err.message}`);
        scheduleReconnect();
        return;
    }

    ws.onopen = () => {
        setStatus('connected', `Connected to ${settings.wsUrl}`);
        ws.send(JSON.stringify({
            type: 'hello',
            host: window.__TAURITAVERN__ ? 'TauriTavern' : 'SillyTavern',
        }));
    };

    ws.onmessage = async (event) => {
        let msg;
        try {
            msg = JSON.parse(event.data);
        } catch {
            return;
        }
        if (!msg || typeof msg.id === 'undefined' || !msg.method) return;

        try {
            const result = await handleRpcMethod(msg.method, msg.params || {});
            ws?.send(JSON.stringify({ id: msg.id, result }));
        } catch (err) {
            ws?.send(JSON.stringify({
                id: msg.id,
                error: { message: err?.message || String(err) },
            }));
        }
    };

    ws.onerror = () => {
        setStatus('disconnected', 'Connection failed (is the MCP bridge running?).');
    };

    ws.onclose = () => {
        ws = null;
        setStatus('disconnected', 'Connection closed.');
        scheduleReconnect();
    };
}

function renderSettingsPanel() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('wi-bridge-drawer')) return;

    const settings = getSettings();
    const html = `
    <div id="wi-bridge-drawer" class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>WorldInfo Bridge (MCP)</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="wi-bridge-panel">
          <div class="wi-bridge-status-row">
            <span>Status</span>
            <span id="wi-bridge-status-badge" class="wi-bridge-badge disconnected">Disconnected</span>
          </div>
          <div class="wi-bridge-row">
            <label for="wi-bridge-url">Bridge WebSocket URL</label>
            <input id="wi-bridge-url" type="text" class="text_pole" value="${settings.wsUrl}" />
          </div>
          <div class="wi-bridge-row">
            <label for="wi-bridge-token">Auth Token (optional)</label>
            <input id="wi-bridge-token" type="password" class="text_pole" value="${settings.token}" placeholder="Leave empty if not set" />
          </div>
          <label class="checkbox_label">
            <input id="wi-bridge-autoconnect" type="checkbox" ${settings.autoConnect ? 'checked' : ''} />
            <span>Auto-connect & reconnect</span>
          </label>
          <div class="wi-bridge-actions">
            <button id="wi-bridge-reconnect-btn" class="menu_button">Reconnect</button>
            <button id="wi-bridge-disconnect-btn" class="menu_button">Disconnect</button>
          </div>
          <div id="wi-bridge-log" class="wi-bridge-log">Waiting to connect...</div>
        </div>
      </div>
    </div>`;

    container.insertAdjacentHTML('beforeend', html);

    document.getElementById('wi-bridge-url')?.addEventListener('change', (e) => {
        settings.wsUrl = e.target.value.trim() || DEFAULT_SETTINGS.wsUrl;
        saveSettings();
    });
    document.getElementById('wi-bridge-token')?.addEventListener('change', (e) => {
        settings.token = e.target.value;
        saveSettings();
    });
    document.getElementById('wi-bridge-autoconnect')?.addEventListener('change', (e) => {
        settings.autoConnect = e.target.checked;
        saveSettings();
        if (settings.autoConnect) connectWebSocket();
    });
    document.getElementById('wi-bridge-reconnect-btn')?.addEventListener('click', () => {
        disconnectWebSocket();
        connectWebSocket();
    });
    document.getElementById('wi-bridge-disconnect-btn')?.addEventListener('click', () => {
        settings.autoConnect = false;
        const cb = document.getElementById('wi-bridge-autoconnect');
        if (cb) cb.checked = false;
        saveSettings();
        disconnectWebSocket();
    });

    updatePanelUI();
}

(function init() {
    const start = () => {
        renderSettingsPanel();
        const settings = getSettings();
        if (settings.autoConnect) {
            connectWebSocket();
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(start, 500));
    } else {
        setTimeout(start, 500);
    }
})();
