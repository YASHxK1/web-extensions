'use strict';

/**
 * Offscreen audio host. The background service worker creates this document
 * only when a completion sound needs to play, then closes it after the bundled
 * MP3 has finished. No network requests are involved.
 */

const notificationSound = document.getElementById('notificationSound');

let playbackId = 0;
let finishCurrentPlayback = null;

function requestOffscreenClose() {
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'CHIME_FINISHED'
  }).catch((error) => {
    // The worker may be shutting down; the document will be reused or cleaned
    // up on the next offscreen lifecycle check.
    console.warn('Pomodoro: could not report sound completion.', error);
  });
}

function stopPreviousPlayback() {
  if (finishCurrentPlayback) {
    const finish = finishCurrentPlayback;
    finishCurrentPlayback = null;
    finish();
  }
}

function waitForPlaybackToFinish() {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = () => {
      if (settled) return;
      settled = true;

      notificationSound.removeEventListener('ended', finish);
      notificationSound.removeEventListener('error', finish);
      if (timer !== null) clearTimeout(timer);
      if (finishCurrentPlayback === finish) finishCurrentPlayback = null;
      resolve();
    };

    finishCurrentPlayback = finish;
    notificationSound.addEventListener('ended', finish);
    notificationSound.addEventListener('error', finish);

    const durationMs = Number.isFinite(notificationSound.duration) && notificationSound.duration > 0
      ? notificationSound.duration * 1000
      : 15000;
    const timeoutMs = Math.max(5000, Math.min(durationMs + 2500, 60000));

    timer = setTimeout(finish, timeoutMs);
  });
}

async function playNotificationSound() {
  const currentPlaybackId = ++playbackId;
  stopPreviousPlayback();

  notificationSound.pause();
  try {
    notificationSound.currentTime = 0;
  } catch (error) {
    // Some media implementations reject seeking before metadata is loaded.
  }

  const playbackFinished = waitForPlaybackToFinish();

  try {
    await notificationSound.play();
  } catch (error) {
    console.warn('Pomodoro: notification sound could not play.', error);
    if (currentPlaybackId === playbackId) {
      stopPreviousPlayback();
      requestOffscreenClose();
    }
    return;
  }

  if (currentPlaybackId !== playbackId) return;

  await playbackFinished;

  if (currentPlaybackId !== playbackId) return;
  requestOffscreenClose();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen' || message.type !== 'PLAY_CHIME') {
    return false;
  }

  // Acknowledge immediately; the background does not need to stay blocked
  // while the sound plays.
  sendResponse({ ok: true });
  playNotificationSound().catch((error) => {
    console.warn('Pomodoro: notification sound playback failed.', error);
    requestOffscreenClose();
  });

  return false;
});
