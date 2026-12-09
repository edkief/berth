import { api } from './api.js';
import { attentionStatus, barTone, escHtml, fmtCpu, fmtDate, fmtMem } from './format.js';
import { RALPH_STATES, ralphView } from './ralph-state.mjs';

const PANEL_MS = { health: 5000, logs: 3000 };

function meter(label, id) {
  return `<div class="meter"><div class="meter--compact"><span>${label}</span><strong data-metric="${id}">—</strong><i><b data-metric-bar="${id}"></b></i></div></div>`;
}

function summary(health) {
  if (!health.available) return 'unreachable';
  const result = health.health || {};
  return [result.ready ? 'ready' : 'not ready', result.stage, result.terminalReady ? 'terminal up' : 'terminal down'].filter(Boolean).join(' · ');
}

function statusClass(status) { return `status status--${String(status || 'unknown').replace(/[^a-z-]/g, '')}`; }

export function createSessionCard(session, { onTerminate, onOpenTerminal, onOpenCodex, onOpenClaude, onOpenRalph, onOpenFiles, onOpenCode }) {
  const card = document.createElement('article');
  card.className = 'session-card';
  card.dataset.session = session.id;
  card.innerHTML = `
    <div class="session-card__content">
      <div class="session-card__main">
        <div>
          <div class="session-title"><h3 data-role="name"></h3></div>
          <div class="session-meta"><span data-role="repo"></span><span data-role="started"></span></div>
          <p class="session-message" data-role="message"></p>
        </div>
        <div class="session-side">
          <span data-role="status"></span>
          <div class="session-meters">${meter('CPU', 'cpu')}${meter('Mem', 'memory')}</div>
          <div class="session-actions">
            <div class="launch-group" role="group" aria-label="Open an agent">
              <button class="launch-group__item" data-action="claude" aria-label="Open Claude">Claude</button>
              <button class="launch-group__item" data-action="codex" aria-label="Open Codex">Codex</button>
              <button class="launch-group__item" data-action="ralph" aria-label="Open Ralph" hidden>Ralph</button>
            </div>
            <button class="button button--secondary button--small" data-action="terminal">Terminal</button>
            <button class="button button--secondary button--small" data-action="files" hidden>Files</button>
            <button class="button button--secondary button--small" data-action="code" hidden>VS Code</button>
            <button class="button button--danger button--small" data-action="terminate">Terminate</button>
          </div>
        </div>
      </div>
      <div class="session-diagnostics">
        <details class="details" data-panel="health"><summary>Health <span class="details__status" data-panel-status="health"></span></summary><div class="diagnostic"><div class="diagnostic-toolbar"><label class="toggle"><input type="checkbox" checked data-auto="health"><span class="toggle__track" aria-hidden="true"></span><span>Auto-refresh</span></label><a data-raw="health" target="_blank" rel="noopener">Open raw</a></div><pre data-panel-output="health">Open to load health information.</pre></div></details>
        <details class="details" data-panel="logs"><summary>Logs <span class="details__status" data-panel-status="logs"></span></summary><div class="diagnostic"><div class="diagnostic-toolbar"><label class="toggle"><input type="checkbox" checked data-auto="logs"><span class="toggle__track" aria-hidden="true"></span><span>Auto-refresh</span></label><label class="lines-control">Lines <select data-lines><option value="200">200</option><option value="500" selected>500</option><option value="2000">2000</option><option value="5000">5000</option></select></label><a data-raw="logs" target="_blank" rel="noopener">Open raw</a></div><pre data-panel-output="logs">Open to load logs.</pre></div></details>
      </div>
    </div>`;

  const action = role => card.querySelector(`[data-action="${role}"]`);
  action('claude').addEventListener('click', () => onOpenClaude(card._session));
  action('codex').addEventListener('click', () => onOpenCodex(card._session));
  action('ralph').addEventListener('click', () => onOpenRalph(card._session));
  action('terminal').addEventListener('click', () => onOpenTerminal(card._session));
  action('files').addEventListener('click', () => onOpenFiles(card._session));
  action('code').addEventListener('click', () => onOpenCode(card._session));
  action('terminate').addEventListener('click', () => onTerminate(card._session));
  wirePanels(card);
  updateSessionCard(card, session);
  return card;
}

export function updateSessionCard(card, session) {
  card._session = session;
  card.querySelector('[data-role="name"]').textContent = session.repoFullName || session.displayName;
  const badge = card.querySelector('[data-role="status"]');
  badge.className = statusClass(session.status);
  badge.textContent = session.status || 'unknown';
  const oom = session.restartCount > 0 && session.lastTerminationReason === 'OOMKilled' ? ` · restarted ${session.restartCount}× (OOMKilled)` : '';
  // A live kubectl grant (berth-kube): visible for as long as it lasts.
  const kube = session.kube
    ? ` <span class="kube-grant kube-grant--${escHtml(session.kube.access)}" title="Approved kubectl access (${session.kube.access === 'rw' ? 'cluster-admin' : 'view'}) until ${escHtml(fmtDate(session.kube.expiresAt))}">kubectl ${escHtml(session.kube.access)} · until ${escHtml(new Date(session.kube.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span>`
    : '';
  card.querySelector('[data-role="repo"]').innerHTML = `<span class="branch">${escHtml(session.branch)}</span>${oom}${kube}`;
  card.querySelector('[data-role="started"]').textContent = fmtDate(session.startedAt);
  card.querySelector('[data-role="message"]').textContent = session.message || '';
  const terminal = card.querySelector('[data-action="terminal"]');
  terminal.disabled = !session.terminalReady;
  terminal.title = !session.terminalReady ? session.message || 'Workspace is still starting' : session.authFailed ? 'Claude needs a login — run /login here' : '';
  const codex = card.querySelector('[data-action="codex"]');
  codex.disabled = session.phase !== 'Running';
  codex.title = codex.disabled ? session.message || 'Workspace is still starting' : '';
  // A sidecar, so independent of claude: up whenever the pod runs. Hidden for
  // pods started without it.
  const files = card.querySelector('[data-action="files"]');
  files.hidden = !session.filesUrl;
  files.disabled = session.phase !== 'Running';
  files.title = files.disabled ? session.message || 'Workspace is still starting' : 'Browse, upload and download workspace files';
  // code-server runs in the workspace container under supervisord, so it is
  // up once the pod runs; the proxy shows a refreshing page until it answers.
  // Hidden for pods started without CODE_ENABLE.
  const code = card.querySelector('[data-action="code"]');
  code.hidden = !session.codeUrl;
  code.disabled = session.phase !== 'Running';
  code.title = code.disabled ? session.message || 'Workspace is still starting' : 'Open VS Code on this workspace';
  const claude = card.querySelector('[data-action="claude"]');
  claude.disabled = !session.claudeUrl || !session.ready;
  claude.title = claude.disabled
    ? session.claudeUrl ? session.message || 'Claude session is reconnecting' : 'Claude session link is still being discovered'
    : '';
  // The button follows the agent's view of Ralph (re-read with every sessions
  // poll), not the workspace status; the dot says which state it is in.
  const ralph = card.querySelector('[data-action="ralph"]');
  const view = ralphView(session.ralph);
  ralph.hidden = !session.ralphUrl;
  ralph.disabled = !view.action;
  ralph.title = session.ralphUrl ? view.title : '';
  ralph.setAttribute('aria-label', view.label);
  for (const state of RALPH_STATES) ralph.classList.toggle(`launch-group__item--ralph-${state}`, state === view.state);
  card.querySelector('[data-raw="health"]').href = `/api/sessions/${encodeURIComponent(session.id)}/health`;
  card.querySelector('[data-raw="logs"]').href = `/api/sessions/${encodeURIComponent(session.id)}/logs?tail=${card.querySelector('[data-lines]').value}`;
}

export function updateSessionMetrics(card, stats) {
  if (!card || !stats) return;
  setMetric(card, 'cpu', stats.cpuMillicores, stats.cpuLimitMillicores, fmtCpu);
  setMetric(card, 'memory', stats.memMiB, stats.memLimitMiB, fmtMem);
}

function setMetric(card, name, value, limit, formatter) {
  const label = card.querySelector(`[data-metric="${name}"]`);
  const bar = card.querySelector(`[data-metric-bar="${name}"]`);
  if (!label || value == null) return;
  label.textContent = formatter(value);
  const percent = limit ? Math.min(100, value / limit * 100) : 0;
  bar.style.width = `${percent}%`;
  bar.className = barTone(percent);
}

function wirePanels(card) {
  for (const kind of Object.keys(PANEL_MS)) {
    const panel = card.querySelector(`[data-panel="${kind}"]`);
    panel.addEventListener('toggle', () => {
      panel.parentElement.classList.toggle('has-open-panel', Boolean(panel.parentElement.querySelector('.details[open]')));
      panel.open ? refreshPanel(card, kind, true) : stopPanel(card, kind);
    });
    card.querySelector(`[data-auto="${kind}"]`).addEventListener('change', () => { stopPanel(card, kind); if (panel.open) refreshPanel(card, kind, true); });
  }
  card.querySelector('[data-lines]').addEventListener('change', event => {
    const session = card._session;
    card.querySelector('[data-raw="logs"]').href = `/api/sessions/${encodeURIComponent(session.id)}/logs?tail=${event.target.value}`;
    if (card.querySelector('[data-panel="logs"]').open) refreshPanel(card, 'logs', true);
  });
}

function stopPanel(card, kind) { clearTimeout(card._panelTimers?.[kind]); }

async function refreshPanel(card, kind, schedule) {
  const panel = card.querySelector(`[data-panel="${kind}"]`);
  if (!panel.open || !card.isConnected) return stopPanel(card, kind);
  const out = card.querySelector(`[data-panel-output="${kind}"]`);
  const status = card.querySelector(`[data-panel-status="${kind}"]`);
  try {
    if (kind === 'health') {
      const data = await api.health(card._session.id);
      out.textContent = data.available ? JSON.stringify(data.health, null, 2) : data.message || 'No health information';
      status.textContent = summary(data);
    } else {
      const text = await api.logs(card._session.id, card.querySelector('[data-lines]').value);
      const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
      out.textContent = text || '(no output yet)';
      if (atBottom) out.scrollTop = out.scrollHeight;
      status.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    }
  } catch (error) { status.textContent = error.message || 'Fetch failed'; }
  if (schedule && card.querySelector(`[data-auto="${kind}"]`).checked) {
    card._panelTimers ||= {};
    stopPanel(card, kind);
    card._panelTimers[kind] = setTimeout(() => refreshPanel(card, kind, true), PANEL_MS[kind]);
  }
}

export function isAttention(session) { return attentionStatus(session.status); }
