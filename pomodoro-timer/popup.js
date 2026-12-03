'use strict';

const DEFAULT_DURATIONS = Object.freeze({
  focus: 25,
  shortBreak: 5,
  longBreak: 15
});

const PHASE_LABELS = Object.freeze({
  focus: 'Focus',
  shortBreak: 'Short Break',
  longBreak: 'Long Break'
});

const STATUS_LABELS = Object.freeze({
  idle: 'Ready',
  running: 'Running',
  paused: 'Paused'
});

const STATE_KEYS = [
  'phase',
  'status',
  'endTime',
  'remainingMs',
  'completedFocusSessions',
  'durations',
  'soundEnabled'
];

const ICONS = {
  play: '<svg viewBox="0 0 16 16" focusable="false"><path d="M5 3.2v9.6l7.2-4.8L5 3.2Z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 16 16" focusable="false"><path d="M4.2 3h2.7v10H4.2V3Zm4.9 0h2.7v10H9.1V3Z" fill="currentColor"/></svg>'
};

const els = {};
let state = createDefaultState();
let tickerId = null;
let toastTimer = null;
let settingsOpen = false;
let busy = false;
let lastZeroRefreshAt = 0;

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}

function boot() {
  init().catch((error) => {
    console.error('Pomodoro: popup failed to initialize.', error);
  });
}

async function init() {
  cacheElements();
  bindEvents();

  // Paint immediately from defaults, then replace with stored state. Both
  // reads are local and complete in a few milliseconds.
  renderAll({ syncSettings: true });

  try {
    const stored = await storageGet(STATE_KEYS);
    state = normalizeState(stored);
    renderAll({ syncSettings: true });
  } catch (error) {
    console.warn('Pomodoro: could not read local timer state.', error);
  }

  tickerId = setInterval(tick, 250);

  try {
    const response = await sendMessage({ type: 'GET_STATE' });
    if (response && response.state) {
      state = normalizeState(response.state);
      renderAll({ syncSettings: !settingsOpen });
    }
  } catch (error) {
    showToast('Timer service is unavailable.');
    console.warn('Pomodoro: could not load timer state.', error);
  }
}

function cacheElements() {
  const ids = [
    'soundToggle',
    'settingsToggle',
    'phaseLabel',
    'statusLabel',
    'timeDisplay',
    'progressFill',
    'cycleDots',
    'cycleText',
    'primaryBtn',
    'primaryIcon',
    'primaryLabel',
    'resetBtn',
    'skipBtn',
    'settingsPanel',
    'focusInput',
    'shortBreakInput',
    'longBreakInput',
    'formError',
    'saveSettingsBtn',
    'defaultSettingsBtn',
    'footerHint',
    'toast'
  ];

  for (const id of ids) {
    els[id] = document.getElementById(id);
  }
}

function bindEvents() {
  els.primaryBtn.addEventListener('click', handlePrimary);
  els.resetBtn.addEventListener('click', () => runCommand('RESET'));
  els.skipBtn.addEventListener('click', () => runCommand('SKIP'));
  els.soundToggle.addEventListener('click', toggleSound);
  els.settingsToggle.addEventListener('click', () => setSettingsOpen(!settingsOpen));
  els.saveSettingsBtn.addEventListener('click', saveDurations);
  els.defaultSettingsBtn.addEventListener('click', resetDurations);

  for (const input of [els.focusInput, els.shortBreakInput, els.longBreakInput]) {
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      if (!els.formError.textContent) return;
      clearFormError();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveDurations();
      }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && settingsOpen) {
      setSettingsOpen(false);
      els.settingsToggle.focus();
    }
  });

  chrome.storage.onChanged.addListener(handleStorageChange);
  window.addEventListener('pagehide', stopTicker, { once: true });
}

function createDefaultState() {
  return {
    phase: 'focus',
    status: 'idle',
    endTime: null,
    remainingMs: DEFAULT_DURATIONS.focus * 60 * 1000,
    completedFocusSessions: 0,
    durations: { ...DEFAULT_DURATIONS },
    soundEnabled: true
  };
}

function isPhase(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PHASE_LABELS, value);
}

function normalizeDurations(value) {
  const source = value && typeof value === 'object' ? value : {};
  const normalize = (candidate, fallback) => {
    const number = typeof candidate === 'number' ? candidate : Number(candidate);
    return Number.isInteger(number) && number >= 1 && number <= 120 ? number : fallback;
  };

  return {
    focus: normalize(source.focus, DEFAULT_DURATIONS.focus),
    shortBreak: normalize(source.shortBreak, DEFAULT_DURATIONS.shortBreak),
    longBreak: normalize(source.longBreak, DEFAULT_DURATIONS.longBreak)
  };
}

function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const durations = normalizeDurations(source.durations);
  const phase = isPhase(source.phase) ? source.phase : 'focus';
  let status = Object.prototype.hasOwnProperty.call(STATUS_LABELS, source.status)
    ? source.status
    : 'idle';

  let endTime = Number.isFinite(source.endTime) && source.endTime > 0
    ? Math.round(source.endTime)
    : null;

  if (status === 'running' && !endTime) {
    status = 'paused';
  }
  if (status !== 'running') {
    endTime = null;
  }

  const remainingMs = Number.isFinite(source.remainingMs) && source.remainingMs > 0
    ? Math.round(source.remainingMs)
    : durations[phase] * 60 * 1000;

  const completedFocusSessions = Number.isInteger(source.completedFocusSessions) &&
    source.completedFocusSessions >= 0
    ? source.completedFocusSessions
    : 0;

  return {
    phase,
    status,
    endTime,
    remainingMs,
    completedFocusSessions,
    durations,
    soundEnabled: typeof source.soundEnabled === 'boolean' ? source.soundEnabled : true
  };
}

function storageGet(keys) {
  return new Promise((resolve, reject) => {
    try {
      chrome.storage.local.get(keys, (items) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }
        resolve(items || {});
      });
    } catch (error) {
      reject(error);
    }
  });
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    let settled = false;

    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (settled) return;
        settled = true;

        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }
        if (!response) {
          reject(new Error('The timer did not respond.'));
          return;
        }
        if (response.ok === false) {
          reject(new Error(response.error || 'The timer could not complete that action.'));
          return;
        }

        resolve(response);
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        reject(error);
      }
    }
  });
}

function handleStorageChange(changes, areaName) {
  if (areaName !== 'local') return;

  let changed = false;
  const merged = { ...state };

  for (const key of STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(changes, key)) {
      merged[key] = changes[key].newValue;
      changed = true;
    }
  }

  if (!changed) return;

  state = normalizeState(merged);
  const active = document.activeElement;
  const typingInSettings = settingsOpen &&
    active &&
    (active === els.focusInput || active === els.shortBreakInput || active === els.longBreakInput);

  renderAll({ syncSettings: !typingInSettings });
}

function getRemainingMs() {
  if (state.status === 'running' && state.endTime) {
    return Math.max(0, state.endTime - Date.now());
  }
  return Math.max(0, state.remainingMs);
}

function getTotalMs() {
  return state.durations[state.phase] * 60 * 1000;
}

function formatClock(milliseconds) {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function clockAriaLabel(milliseconds) {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const minuteText = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const secondText = `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  return `${minuteText} and ${secondText} remaining`;
}

function renderAll({ syncSettings = false } = {}) {
  document.body.dataset.phase = state.phase;
  document.body.dataset.status = state.status;

  els.phaseLabel.textContent = PHASE_LABELS[state.phase];
  els.statusLabel.textContent = STATUS_LABELS[state.status];

  renderTimeAndProgress();
  renderPrimaryButton();
  renderCycle();
  renderSound();
  renderFooter();

  if (syncSettings) {
    syncDurationInputs(false);
  }
}

function renderTimeAndProgress() {
  const remaining = getRemainingMs();
  const total = Math.max(1, getTotalMs());
  const clockText = formatClock(remaining);

  if (els.timeDisplay.textContent !== clockText) {
    els.timeDisplay.textContent = clockText;
    els.timeDisplay.setAttribute('aria-label', clockAriaLabel(remaining));
  }
  els.timeDisplay.classList.toggle('is-long', clockText.length > 5);

  const elapsedRatio = Math.min(1, Math.max(0, 1 - remaining / total));
  els.progressFill.style.width = `${(elapsedRatio * 100).toFixed(2)}%`;
}

function renderPrimaryButton() {
  const isRunning = state.status === 'running';
  els.primaryLabel.textContent = isRunning ? 'Pause' : state.status === 'paused' ? 'Resume' : 'Start';
  els.primaryIcon.innerHTML = isRunning ? ICONS.pause : ICONS.play;
  els.primaryBtn.setAttribute('aria-label', isRunning
    ? 'Pause timer'
    : state.status === 'paused' ? 'Resume timer' : 'Start timer');
  els.primaryBtn.disabled = busy;
  els.resetBtn.disabled = busy;
  els.skipBtn.disabled = busy;
}

function renderCycle() {
  let completedInCycle = state.completedFocusSessions % 4;
  if (completedInCycle === 0 && state.completedFocusSessions > 0 && state.phase === 'longBreak') {
    completedInCycle = 4;
  }

  const dots = [];
  for (let index = 0; index < 4; index += 1) {
    const dot = document.createElement('span');
    dot.className = index < completedInCycle ? 'cycle-dot filled' : 'cycle-dot';
    dots.push(dot);
  }
  els.cycleDots.replaceChildren(...dots);

  if (completedInCycle === 4) {
    els.cycleText.textContent = 'Long break earned';
  } else {
    els.cycleText.textContent = `${completedInCycle} of 4 focus sessions`;
  }
}

function renderSound() {
  const enabled = state.soundEnabled;
  els.soundToggle.setAttribute('aria-pressed', String(enabled));
  els.soundToggle.setAttribute('aria-label', enabled
    ? 'Mute completion sound'
    : 'Unmute completion sound');
  els.soundToggle.title = enabled ? 'Sound on' : 'Sound off';
}

function renderFooter() {
  if (state.phase === 'focus') {
    const nextBreak = (state.completedFocusSessions + 1) % 4 === 0 ? 'long break' : 'short break';
    els.footerHint.textContent = `Focus for ${state.durations.focus} min, then a ${nextBreak}.`;
  } else if (state.phase === 'shortBreak') {
    els.footerHint.textContent = `Short break for ${state.durations.shortBreak} min, then focus.`;
  } else {
    els.footerHint.textContent = `Long break for ${state.durations.longBreak} min, then focus.`;
  }
}

function syncDurationInputs(force) {
  if (!force && settingsOpen) {
    const active = document.activeElement;
    if (active === els.focusInput || active === els.shortBreakInput || active === els.longBreakInput) {
      return;
    }
  }

  els.focusInput.value = String(state.durations.focus);
  els.shortBreakInput.value = String(state.durations.shortBreak);
  els.longBreakInput.value = String(state.durations.longBreak);
}

function tick() {
  if (!state) return;

  const remaining = getRemainingMs();
  renderTimeAndProgress();

  if (state.status === 'running' && remaining <= 0 && Date.now() - lastZeroRefreshAt > 2000) {
    // The completion alarm normally lands first. This is a fallback for the
    // brief window where the popup is open and the alarm callback is delayed.
    lastZeroRefreshAt = Date.now();
    void refreshState();
  }
}

async function refreshState() {
  try {
    const response = await sendMessage({ type: 'GET_STATE' });
    if (response && response.state) {
      state = normalizeState(response.state);
      renderAll({ syncSettings: !settingsOpen });
    }
  } catch (error) {
    console.warn('Pomodoro: could not refresh timer state.', error);
  }
}

function stopTicker() {
  if (tickerId !== null) {
    clearInterval(tickerId);
    tickerId = null;
  }
}

function setBusy(value) {
  busy = value;
  els.primaryBtn.disabled = value;
  els.resetBtn.disabled = value;
  els.skipBtn.disabled = value;
}

async function handlePrimary() {
  if (busy) return;
  await runCommand(state.status === 'running' ? 'PAUSE' : 'START');
}

async function runCommand(type) {
  setBusy(true);

  try {
    const response = await sendMessage({ type });
    if (response && response.state) {
      state = normalizeState(response.state);
      renderAll({ syncSettings: !settingsOpen });
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'The timer could not complete that action.');
    console.warn(`Pomodoro: ${type} command failed.`, error);
  } finally {
    setBusy(false);
  }
}

async function toggleSound() {
  const previous = state.soundEnabled;
  const next = !previous;

  state = { ...state, soundEnabled: next };
  renderSound();
  els.soundToggle.disabled = true;

  try {
    const response = await sendMessage({ type: 'SET_SOUND', soundEnabled: next });
    if (response && response.state) {
      state = normalizeState(response.state);
      renderAll({ syncSettings: !settingsOpen });
    }
  } catch (error) {
    state = { ...state, soundEnabled: previous };
    renderSound();
    showToast('Could not update sound.');
    console.warn('Pomodoro: sound toggle failed.', error);
  } finally {
    els.soundToggle.disabled = false;
  }
}

function setSettingsOpen(open) {
  settingsOpen = Boolean(open);
  document.body.classList.toggle('settings-open', settingsOpen);
  els.settingsPanel.toggleAttribute('inert', !settingsOpen);
  els.settingsPanel.setAttribute('aria-hidden', String(!settingsOpen));
  els.settingsToggle.setAttribute('aria-expanded', String(settingsOpen));
  els.settingsToggle.setAttribute('aria-label', settingsOpen
    ? 'Close timer settings'
    : 'Open timer settings');

  if (settingsOpen) {
    syncDurationInputs(true);
    clearFormError();
    requestAnimationFrame(() => els.focusInput.focus({ preventScroll: true }));
  }
}

function readDurationForm() {
  const fields = [
    { element: els.focusInput, key: 'focus', label: 'Focus' },
    { element: els.shortBreakInput, key: 'shortBreak', label: 'Short break' },
    { element: els.longBreakInput, key: 'longBreak', label: 'Long break' }
  ];
  const durations = {};
  let firstError = '';

  for (const field of fields) {
    const raw = field.element.value.trim();
    const number = Number(raw);
    const valid = /^\d+$/.test(raw) && Number.isInteger(number) && number >= 1 && number <= 120;

    field.element.setAttribute('aria-invalid', String(!valid));
    if (valid) {
      durations[field.key] = number;
    } else if (!firstError) {
      firstError = `${field.label} must be a whole number from 1 to 120 minutes.`;
    }
  }

  if (firstError) return { ok: false, error: firstError };
  return { ok: true, durations };
}

async function saveDurations() {
  clearFormError();
  const parsed = readDurationForm();

  if (!parsed.ok) {
    showFormError(parsed.error);
    return;
  }

  els.saveSettingsBtn.disabled = true;

  try {
    const response = await sendMessage({ type: 'SET_DURATIONS', durations: parsed.durations });
    if (response && response.state) {
      state = normalizeState(response.state);
      renderAll({ syncSettings: false });
    }
    syncDurationInputs(true);
    clearFormError();
    showToast('Durations saved.');
  } catch (error) {
    showFormError(error instanceof Error ? error.message : 'Could not save durations.');
    console.warn('Pomodoro: saving durations failed.', error);
  } finally {
    els.saveSettingsBtn.disabled = false;
  }
}

async function resetDurations() {
  els.defaultSettingsBtn.disabled = true;
  clearFormError();

  try {
    const response = await sendMessage({ type: 'RESET_DURATIONS' });
    if (response && response.state) {
      state = normalizeState(response.state);
      renderAll({ syncSettings: false });
    }
    syncDurationInputs(true);
    clearFormError();
    showToast('Defaults restored (25/5/15).');
  } catch (error) {
    showFormError(error instanceof Error ? error.message : 'Could not restore defaults.');
    console.warn('Pomodoro: restoring defaults failed.', error);
  } finally {
    els.defaultSettingsBtn.disabled = false;
  }
}

function showFormError(message) {
  els.formError.textContent = message;
}

function clearFormError() {
  els.formError.textContent = '';
  for (const input of [els.focusInput, els.shortBreakInput, els.longBreakInput]) {
    input.removeAttribute('aria-invalid');
  }
}

function showToast(message) {
  if (!els.toast) return;

  els.toast.textContent = message;
  els.toast.classList.add('show');

  if (toastTimer !== null) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
    toastTimer = null;
  }, 2200);
}
