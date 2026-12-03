# Pomodoro Timer

A standalone Chrome extension (Manifest V3) for focused work sessions, built with vanilla HTML, CSS, and JavaScript. No build step, external libraries, or network requests.

## Install

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this `pomodoro-timer` folder

## Features

- 25-minute focus sessions, 5-minute short breaks, and a 15-minute long break after every four completed focus sessions
- Start / pause, reset the current phase, and skip to the next phase
- Custom focus, short-break, and long-break durations from 1 to 120 minutes
- Toolbar badge with remaining minutes and phase-specific colors
- Desktop notification when a phase ends
- Bundled notification sound (`sounds/notification.mp3`) played through an offscreen document
- Timer state survives the popup closing, service-worker suspension, and browser restarts
- Sound toggle and collapsed-on-demand settings panel in a 300px popup

## Notification sound

The completion sound is the bundled file at `sounds/notification.mp3`. Replace that file with another MP3 using the same path to customize it; no manifest change is required.

## How persistence works

`chrome.storage.local` is the source of truth. While a timer is running, `background.js` schedules:

- one exact `chrome.alarms` alarm at `endTime` for phase completion
- a one-minute periodic alarm for badge updates
- one one-shot alarm in the final minute so the badge can show `<1`

No `setInterval` or long-lived timer is used in the service worker. Pausing, resetting, or skipping clears the alarms immediately. `chrome.runtime.onStartup` and `chrome.runtime.onInstalled` reconcile stored state and recreate alarms when needed.

## Permissions

Only `alarms`, `storage`, `notifications`, and `offscreen` are requested. Cloud sync storage, host permissions, analytics, accounts, task lists, and website blocking are intentionally excluded.
