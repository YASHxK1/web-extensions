'use strict';

/**
 * Pomodoro Timer - MV3 service worker.
 *
 * The service worker is intentionally stateless between wake-ups. The timer
 * source of truth lives in chrome.storage.local and completion is driven by an
 * exact chrome.alarms alarm, never by polling timers.
 */

const DEFAULT_DURATIONS = Object.freeze({
  focus: 25,
  shortBreak: 5,
  longBreak: 15
});

const PHASES = Object.freeze({
  focus: { label: 'Focus', badgeColor: '#C2413A' },
  shortBreak: { label: 'Short Break', badgeColor: '#2F855A' },
  longBreak: { label: 'Long Break', badgeColor: '#2B6CB0' }
});

const STATUSES = new Set(['idle', 'running', 'paused']);
const STATE_KEYS = [
  'phase',
  'status',
  'endTime',
  'remainingMs',
  'completedFocusSessions',
  'durations',
  'soundEnabled'
];

const COMPLETION_ALARM = 'pomodoro-completion';
const BADGE_ALARM = 'pomodoro-badge';
const LOW_BADGE_ALARM = 'pomodoro-badge-low';

function isPhase(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PHASES, value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clampDuration(value, fallback) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 120) return fallback;
  return number;
}

function normalizeDurations(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    focus: clampDuration(source.focus, DEFAULT_DURATIONS.focus),
    shortBreak: clampDuration(source.shortBreak, DEFAULT_DURATIONS.shortBreak),
    longBreak: clampDuration(source.longBreak, DEFAULT_DURATIONS.longBreak)
  };
}

function validateDurations(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Durations must be an object.');
  }

  const labels = {
    focus: 'Focus',
    shortBreak: 'Short break',
    longBreak: 'Long break'
  };
  const result = {};

  for (const key of Object.keys(labels)) {
    const number = typeof value[key] === 'number' ? value[key] : Number(value[key]);
    if (!Number.isInteger(number) || number < 1 || number > 120) {
      throw new Error(`${labels[key]} duration must be a whole number from 1 to 120 minutes.`);
    }
    result[key] = number;
  }

  return result;
}

function durationMs(durations, phase) {
  return normalizeDurations(durations)[phase] * 60 * 1000;
}

function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const durations = normalizeDurations(source.durations);
  const phase = isPhase(source.phase) ? source.phase : 'focus';
  let status = STATUSES.has(source.status) ? source.status : 'idle';

  let remainingMs = isFiniteNumber(source.remainingMs) && source.remainingMs > 0
    ? Math.round(source.remainingMs)
    : durationMs(durations, phase);

  let endTime = isFiniteNumber(source.endTime) && source.endTime > 0
    ? Math.round(source.endTime)
    : null;

  if (status === 'running' && !endTime) {
    status = 'paused';
  }
  if (status !== 'running') {
    endTime = null;
  }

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

async function readState() {
  const stored = await chrome.storage.local.get(STATE_KEYS);
  return normalizeState(stored);
}

async function writeState(state) {
  const normalized = normalizeState(state);
  await chrome.storage.local.set(normalized);
  return normalized;
}

/**
 * Serializes all reads/writes so a popup action and an alarm firing at the
 * same moment can never complete a phase twice or overwrite each other.
 */
let operationQueue = Promise.resolve();

function serialize(task) {
  const run = operationQueue.then(task, task);
  operationQueue = run.catch(() => {});
  return run;
}

function badgeTextFor(state) {
  if (state.status === 'idle') return '';

  const remaining = state.status === 'running'
    ? Math.max(0, state.endTime - Date.now())
    : Math.max(0, state.remainingMs);

  if (remaining < 60 * 1000) return '<1';
  return String(Math.min(120, Math.ceil(remaining / (60 * 1000))));
}

async function updateBadge(state) {
  try {
    await chrome.action.setBadgeBackgroundColor({
      color: PHASES[state.phase].badgeColor
    });
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      try {
        await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
      } catch (error) {
        // Text color is cosmetic; badge text/color should still update.
      }
    }
    await chrome.action.setBadgeText({ text: badgeTextFor(state) });
  } catch (error) {
    // Badge failures must never stop the timer from being persisted.
    console.warn('Pomodoro: could not update badge.', error);
  }
}

async function clearTimerAlarms() {
  await Promise.all([
    chrome.alarms.clear(COMPLETION_ALARM),
    chrome.alarms.clear(BADGE_ALARM),
    chrome.alarms.clear(LOW_BADGE_ALARM)
  ]);
}

async function scheduleTimerAlarms(state) {
  if (state.status !== 'running' || !state.endTime) {
    await clearTimerAlarms();
    return;
  }

  await clearTimerAlarms();
  await chrome.alarms.create(COMPLETION_ALARM, {
    when: Math.max(state.endTime, Date.now() + 1000)
  });
  await chrome.alarms.create(BADGE_ALARM, {
    delayInMinutes: 1,
    periodInMinutes: 1
  });

  // The periodic alarm lands on whole-minute boundaries, so add one exact
  // one-shot alarm during the final minute to display "<1".
  await chrome.alarms.create(LOW_BADGE_ALARM, {
    when: Math.max(Date.now() + 1000, state.endTime - 59 * 1000)
  });
}

function phaseAfterCompletion(endedPhase, completedFocusSessions) {
  if (endedPhase !== 'focus') return 'focus';
  return completedFocusSessions % 4 === 0 ? 'longBreak' : 'shortBreak';
}

function phaseAfterSkip(phase) {
  return phase === 'focus' ? 'shortBreak' : 'focus';
}

async function notifyCompletion(endedPhase, nextState) {
  const endedLabel = PHASES[endedPhase].label;
  const nextLabel = PHASES[nextState.phase].label;
  const nextMinutes = nextState.durations[nextState.phase];

  await chrome.notifications.create(`pomodoro-${Date.now()}`, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `${endedLabel} complete`,
    message: `${endedLabel} ended. Next: ${nextLabel} (${nextMinutes} min).`,
    priority: 1,
    silent: true
  });
}

let offscreenCreation = null;

async function hasOffscreenDocument() {
  try {
    if (chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') {
      return await chrome.offscreen.hasDocument();
    }
    if (typeof chrome.runtime.getContexts === 'function') {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT']
      });
      return contexts.length > 0;
    }
  } catch (error) {
    console.warn('Pomodoro: could not inspect offscreen documents.', error);
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  if (!offscreenCreation) {
    offscreenCreation = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play the bundled completion notification sound.'
    }).catch(async (error) => {
      // Another event may have created the document in the meantime.
      if (!(await hasOffscreenDocument())) throw error;
    }).finally(() => {
      offscreenCreation = null;
    });
  }

  await offscreenCreation;
}

async function playNotificationSound() {
  await ensureOffscreenDocument();
  await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'PLAY_CHIME'
  });
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch (error) {
    console.warn('Pomodoro: could not close offscreen document.', error);
  }
}

async function finalizeCompletion(state) {
  const endedPhase = state.phase;
  let completedFocusSessions = state.completedFocusSessions;

  if (endedPhase === 'focus') {
    completedFocusSessions += 1;
  }

  const nextPhase = phaseAfterCompletion(endedPhase, completedFocusSessions);
  const nextState = normalizeState({
    ...state,
    phase: nextPhase,
    status: 'idle',
    endTime: null,
    remainingMs: durationMs(state.durations, nextPhase),
    completedFocusSessions
  });

  await writeState(nextState);
  await clearTimerAlarms();
  await updateBadge(nextState);

  try {
    await notifyCompletion(endedPhase, nextState);
  } catch (error) {
    console.warn('Pomodoro: could not show completion notification.', error);
  }

  if (nextState.soundEnabled) {
    try {
      await playNotificationSound();
    } catch (error) {
      console.warn('Pomodoro: could not play completion notification sound.', error);
    }
  }

  return nextState;
}

async function startTimer() {
  return serialize(async () => {
    let state = await readState();
    if (state.status === 'running') {
      await scheduleTimerAlarms(state);
      return state;
    }

    let remainingMs = state.remainingMs;
    if (!(remainingMs > 0)) {
      remainingMs = durationMs(state.durations, state.phase);
    }

    const endTime = Date.now() + remainingMs;
    state = normalizeState({
      ...state,
      status: 'running',
      endTime,
      remainingMs
    });

    await writeState(state);
    await scheduleTimerAlarms(state);
    await updateBadge(state);
    return state;
  });
}

async function pauseTimer() {
  return serialize(async () => {
    const state = await readState();
    if (state.status !== 'running') return state;

    const remainingMs = Math.max(0, state.endTime - Date.now());
    if (remainingMs <= 0) {
      return finalizeCompletion(state);
    }

    const nextState = normalizeState({
      ...state,
      status: 'paused',
      endTime: null,
      remainingMs
    });

    await writeState(nextState);
    await clearTimerAlarms();
    await updateBadge(nextState);
    return nextState;
  });
}

async function resetTimer() {
  return serialize(async () => {
    const state = await readState();
    const nextState = normalizeState({
      ...state,
      status: 'idle',
      endTime: null,
      remainingMs: durationMs(state.durations, state.phase)
    });

    await writeState(nextState);
    await clearTimerAlarms();
    await updateBadge(nextState);
    return nextState;
  });
}

async function skipPhase() {
  return serialize(async () => {
    const state = await readState();
    const nextPhase = phaseAfterSkip(state.phase);
    const nextState = normalizeState({
      ...state,
      phase: nextPhase,
      status: 'idle',
      endTime: null,
      remainingMs: durationMs(state.durations, nextPhase)
    });

    await writeState(nextState);
    await clearTimerAlarms();
    await updateBadge(nextState);
    return nextState;
  });
}

async function applyDurations(durations) {
  return serialize(async () => {
    const state = await readState();
    const nextState = normalizeState({
      ...state,
      durations,
      remainingMs: state.status === 'idle'
        ? durationMs(durations, state.phase)
        : state.remainingMs
    });

    await writeState(nextState);
    await updateBadge(nextState);
    return nextState;
  });
}

async function setSoundEnabled(soundEnabled) {
  return serialize(async () => {
    const state = await readState();
    const nextState = normalizeState({ ...state, soundEnabled });
    await writeState(nextState);
    return nextState;
  });
}

async function getTimerState() {
  return serialize(async () => {
    let state = await readState();

    if (state.status === 'running' && state.endTime <= Date.now()) {
      // The popup may open in the brief window before the alarm callback runs.
      return finalizeCompletion(state);
    }

    if (state.status === 'running') {
      await scheduleTimerAlarms(state);
    } else {
      await clearTimerAlarms();
    }
    await updateBadge(state);
    return state;
  });
}

async function rehydrate() {
  return serialize(async () => {
    let state = await readState();

    if (state.status === 'running') {
      if (!state.endTime || state.endTime <= Date.now()) {
        return finalizeCompletion(state);
      }
      await scheduleTimerAlarms(state);
    } else {
      await clearTimerAlarms();
    }

    await writeState(state);
    await updateBadge(state);
    return state;
  }).catch((error) => {
    console.warn('Pomodoro: could not rehydrate timer state.', error);
  });
}

function safeSendResponse(sendResponse, payload) {
  try {
    sendResponse(payload);
  } catch (error) {
    // The popup may have closed before the async reply was ready.
    console.warn('Pomodoro: message reply could not be delivered.', error);
  }
}

const messageHandlers = {
  GET_STATE: () => getTimerState(),
  START: () => startTimer(),
  PAUSE: () => pauseTimer(),
  RESET: () => resetTimer(),
  SKIP: () => skipPhase(),
  SET_DURATIONS: (message) => applyDurations(validateDurations(message.durations)),
  RESET_DURATIONS: () => applyDurations({ ...DEFAULT_DURATIONS }),
  SET_SOUND: (message) => {
    if (typeof message.soundEnabled !== 'boolean') {
      throw new Error('soundEnabled must be a boolean.');
    }
    return setSoundEnabled(message.soundEnabled);
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (message.target === 'offscreen') return false;

  if (message.type === 'CHIME_FINISHED') {
    void closeOffscreenDocument();
    safeSendResponse(sendResponse, { ok: true });
    return false;
  }

  const handler = messageHandlers[message.type];
  if (!handler) {
    safeSendResponse(sendResponse, { ok: false, error: 'Unknown timer command.' });
    return false;
  }

  Promise.resolve()
    .then(() => handler(message))
    .then((state) => safeSendResponse(sendResponse, { ok: true, state }))
    .catch((error) => {
      console.warn('Pomodoro: command failed.', error);
      safeSendResponse(sendResponse, {
        ok: false,
        error: error instanceof Error ? error.message : 'The timer could not complete that action.'
      });
    });

  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (
    alarm.name !== COMPLETION_ALARM &&
    alarm.name !== BADGE_ALARM &&
    alarm.name !== LOW_BADGE_ALARM
  ) {
    return;
  }

  void serialize(async () => {
    const state = await readState();

    if (state.status !== 'running' || !state.endTime) {
      await clearTimerAlarms();
      await updateBadge(state);
      return;
    }

    if (state.endTime <= Date.now()) {
      await finalizeCompletion(state);
      return;
    }

    if (alarm.name === COMPLETION_ALARM) {
      // Never fire a completion early; Chrome can occasionally deliver an
      // alarm a little ahead of the requested timestamp.
      await chrome.alarms.create(COMPLETION_ALARM, { when: state.endTime });
    }

    await updateBadge(state);
  }).catch((error) => {
    console.warn('Pomodoro: alarm handling failed.', error);
  });
});

chrome.runtime.onStartup.addListener(() => {
  void rehydrate();
});

chrome.runtime.onInstalled.addListener(() => {
  void rehydrate();
});

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId.startsWith('pomodoro-')) {
    chrome.notifications.clear(notificationId).catch((error) => {
      console.warn('Pomodoro: could not clear notification.', error);
    });
  }
});
