import './room.css';
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { availableMonitors, getCurrentWindow, PhysicalPosition } from '@tauri-apps/api/window';
import { KuroCatEngine } from '../catEngine';
import { BUILTIN_WEB_CATS } from '../../website/src/builtinCats';
import { applyDomTranslations, setActiveLocale, t } from '../i18n';
import type { GuestView } from './desktopRoom';
import { HeadStroke } from './headStroke';
import { DIRECTIONS, type Activity, type Motion, type RoomAction, type Typing } from './protocol';

const guestWindow = getCurrentWindow();
const slot = Number(guestWindow.label.slice('room-guest-'.length));
const positionKey = `kurocat.${guestWindow.label}.position`;
const pet = document.querySelector<HTMLButtonElement>('#guest-pet')!;
const handle = document.querySelector<HTMLButtonElement>('#guest-drag')!;
const engine = new KuroCatEngine(document.querySelector<HTMLCanvasElement>('#guest-canvas')!, { embedded: true });
const keyDelays = { slow: 530, medium: 230, fast: 125 };
const ACTIVITY_TIMEOUT_MS = 1000;
const BURST_TYPING_GRACE_MS = 500;
const KEY_HOLD_MS = 85;
const motionScales = { low: 0.19, medium: 0.32, high: 0.47 };
const headStroke = new HeadStroke();
let lastPetAt = -Infinity;
let guest: GuestView | null = null;
let currentKey: number | null = null;
let keyUpAt = 0;
let nextKeyAt = 0;
let typingUntil = 0;
let motionUntil = 0;
let typing: Typing = 'idle';
let activityTimer = 0;

function releaseKey(): void {
  if (currentKey !== null) engine.onKeyUp(currentKey);
  currentKey = null;
}

function showPointerMotion(motion: Motion | null): void {
  if (!motion) {
    engine.onWindowCursor(0.5, 0.38, false);
    return;
  }
  const angle = DIRECTIONS.indexOf(motion.direction) * Math.PI / 4;
  const distance = motionScales[motion.strength];
  const dx = Math.cos(angle) * distance;
  const dy = Math.sin(angle) * distance;
  engine.onWindowCursor(0.5 + dx, 0.38 + dy * 0.7, false);
  engine.playMultiplayerMouseMove(0.5 + dx, 0.5 + dy);
}

function stopTyping(): void {
  typingUntil = 0;
  nextKeyAt = 0;
  typing = 'idle';
  releaseKey();
}

function stopActivity(): void {
  window.clearInterval(activityTimer);
  activityTimer = 0;
  motionUntil = 0;
  stopTyping();
  showPointerMotion(null);
}

function tick(): void {
  const now = performance.now();
  if (!guest?.connected || now >= Math.max(typingUntil, motionUntil)) {
    stopActivity();
    return;
  }
  if (typing !== 'idle' && now >= typingUntil) stopTyping();
  if (motionUntil && now >= motionUntil) {
    motionUntil = 0;
    showPointerMotion(null);
  }
  if (now >= keyUpAt) releaseKey();
  if (typing !== 'idle' && now >= nextKeyAt && currentKey === null) {
    currentKey = 0x41 + Math.floor(Math.random() * 26);
    engine.playMultiplayerKey(currentKey);
    keyUpAt = now + KEY_HOLD_MS;
    nextKeyAt = now + keyDelays[typing] * (0.82 + Math.random() * 0.36);
  }
}

function startActivityTimer(): void {
  if (!activityTimer) activityTimer = window.setInterval(tick, 35);
  tick();
}

function updateActivity(activity: Activity): void {
  if (!guest?.connected) return;
  const now = performance.now();
  if (activity.typing === 'idle') {
    stopTyping();
  } else {
    if (typingUntil <= now) nextKeyAt = now;
    typing = activity.typing;
    typingUntil = now + ACTIVITY_TIMEOUT_MS;
  }
  motionUntil = activity.motion ? now + ACTIVITY_TIMEOUT_MS : 0;
  showPointerMotion(activity.motion);
  startActivityTimer();
}

function playTypingBurst(): void {
  engine.playMultiplayerBurst();
  // The action and the activity snapshot travel separately. Start typing even if the
  // action arrives first, and let the next snapshot take over (including an idle one).
  const now = performance.now();
  if (typingUntil <= now) nextKeyAt = now;
  typing = 'fast';
  typingUntil = Math.max(typingUntil, now + BURST_TYPING_GRACE_MS);
  startActivityTimer();
}

function render(view: GuestView): void {
  const changed = guest?.member.id !== view.member.id || guest?.member.skin !== view.member.skin;
  if (changed || !view.connected) headStroke.reset();
  if (changed) {
    stopActivity();
    engine.setCatAppearance(view.member.skin, BUILTIN_WEB_CATS.find((skin) => skin.id === view.member.skin));
    engine.triggerWakeDemo();
    if (!guest) engine.start();
  }
  guest = view;
  if (!view.connected) stopActivity();
  pet.disabled = !view.connected;
  handle.hidden = false;
  const name = t(`breeds.${view.member.skin}`);
  handle.textContent = view.connected ? name : `${name} · ${t('multiplayer.offline')}`;
}

async function setupPosition(): Promise<void> {
  try {
    const point = JSON.parse(localStorage.getItem(positionKey) || 'null') as { x: number; y: number } | null;
    if (point && Number.isInteger(point.x) && Number.isInteger(point.y)) {
      const [monitors, size] = await Promise.all([availableMonitors(), guestWindow.outerSize()]);
      if (monitors.some(({ workArea }) => point.x >= workArea.position.x && point.y >= workArea.position.y
        && point.x + size.width <= workArea.position.x + workArea.size.width
        && point.y + size.height <= workArea.position.y + workArea.size.height)) {
        await guestWindow.setPosition(new PhysicalPosition(point.x, point.y));
      }
    }
  } catch { /* Leave the initial position if storage or monitor information is unavailable. */ }
  await guestWindow.onMoved(({ payload: position }) => {
    try { localStorage.setItem(positionKey, JSON.stringify(position)); } catch { /* WebView storage is optional. */ }
  });
}

async function localize(): Promise<void> {
  setActiveLocale('auto', await invoke<string>('get_resolved_locale').catch(() => null));
  applyDomTranslations();
  if (guest) render(guest);
}

function sendPet(): void {
  const now = performance.now();
  if (!guest?.connected || now - lastPetAt < 650) return;
  lastPetAt = now;
  void emitTo('main', 'kuro-room-guest-pet', { slot, member: guest.member.id }).catch(() => {});
}

function onPetPointerMove(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (!guest?.connected || event.pointerType !== 'mouse' || event.buttons !== 0) {
    headStroke.reset();
    return;
  }
  const point = engine.clientToLogical(event.clientX, event.clientY);
  const { head } = engine.getCatHitZonesLogical();
  if (!point || Math.hypot((point.x - head.x) / head.rx, (point.y - head.y) / head.ry) > 1) {
    headStroke.reset();
    return;
  }
  if (headStroke.move(point, performance.now())) sendPet();
}

async function boot(): Promise<void> {
  engine.showKeyBubbles = false;
  engine.setFpsCap(30);
  showPointerMotion(null);
  pet.addEventListener('click', sendPet);
  pet.addEventListener('pointermove', onPetPointerMove);
  pet.addEventListener('pointerdown', () => headStroke.reset());
  pet.addEventListener('pointerleave', () => headStroke.reset());
  pet.addEventListener('pointercancel', () => headStroke.reset());
  window.addEventListener('blur', () => headStroke.reset());
  handle.addEventListener('pointerdown', (event) => {
    if (event.button === 0) void guestWindow.startDragging().catch(() => {});
  });
  const options = { target: guestWindow.label };
  await Promise.all([
    listen<GuestView>('kuro-room-guest-view', ({ payload }) => render(payload), options),
    listen<{ actor: string; activity: Activity }>('kuro-room-guest-activity', ({ payload }) => {
      if (guest?.member.id === payload.actor) updateActivity(payload.activity);
    }, options),
    listen<RoomAction>('kuro-room-guest-action', ({ payload }) => {
      if (guest?.member.id !== payload.target || !guest.connected) return;
      if (payload.kind === 'typing_burst') {
        playTypingBurst();
      } else {
        engine.playMultiplayerPet();
      }
    }, options),
    listen('kuro-settings', () => void localize()),
  ]);
  void setupPosition().catch(() => {});
  await emitTo('main', 'kuro-room-guest-ready', slot);
  void localize();
  window.addEventListener('pagehide', () => {
    stopActivity();
    engine.stop();
    engine.releaseCachedResources();
  });
}

void boot();
