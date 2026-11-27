import './room.css';
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { availableMonitors, getCurrentWindow, PhysicalPosition } from '@tauri-apps/api/window';
import { KuroCatEngine } from '../catEngine';
import { DEFAULT_BUILTIN_CATS, type CatSkinConfig } from '../catSkins';
import { applyDomTranslations, setActiveLocale, t } from '../i18n';
import type { GuestView } from './desktopRoom';
import { DIRECTIONS, type Activity, type Motion, type RoomAction, type Typing } from './protocol';

const guestWindow = getCurrentWindow();
const slot = Number(guestWindow.label.slice('room-guest-'.length));
const positionKey = `kurocat.${guestWindow.label}.position`;
const pet = document.querySelector<HTMLButtonElement>('#guest-pet')!;
const handle = document.querySelector<HTMLButtonElement>('#guest-drag')!;
const engine = new KuroCatEngine(document.querySelector<HTMLCanvasElement>('#guest-canvas')!, { embedded: true });
const keyDelays = { slow: 530, medium: 230, fast: 125 };
const motionScales = { low: 0.19, medium: 0.32, high: 0.47 };
let skins = DEFAULT_BUILTIN_CATS;
let guest: GuestView | null = null;
let currentKey: number | null = null;
let keyUpAt = 0;
let nextKeyAt = 0;
let validUntil = 0;
let typing: Typing = 'idle';
let activityTimer = 0;

function releaseKey(): void {
  if (currentKey !== null) engine.onKeyUp(currentKey);
  currentKey = null;
}

function gaze(motion: Motion | null): void {
  const angle = motion ? DIRECTIONS.indexOf(motion.direction) * Math.PI / 4 : 0;
  const distance = motion ? motionScales[motion.strength] : 0;
  engine.onWindowCursor(0.5 + Math.cos(angle) * distance, 0.38 + Math.sin(angle) * distance * 0.7, false);
}

function stopActivity(): void {
  window.clearInterval(activityTimer);
  activityTimer = 0;
  validUntil = 0;
  nextKeyAt = 0;
  typing = 'idle';
  releaseKey();
  gaze(null);
}

function tick(): void {
  const now = performance.now();
  if (now >= validUntil || !guest?.connected) {
    stopActivity();
    return;
  }
  if (now >= keyUpAt) releaseKey();
  if (typing !== 'idle' && now >= nextKeyAt && currentKey === null && !engine.isInMultiplayerBurst()) {
    currentKey = 0x41 + Math.floor(Math.random() * 26);
    engine.playMultiplayerKey(currentKey);
    keyUpAt = now + 65;
    nextKeyAt = now + keyDelays[typing] * (0.82 + Math.random() * 0.36);
  }
}

function updateActivity(activity: Activity): void {
  if (!guest?.connected) return;
  if (activity.typing === 'idle' && !activity.motion) {
    stopActivity();
    return;
  }
  if (typing === 'idle') nextKeyAt = performance.now();
  typing = activity.typing;
  validUntil = performance.now() + 1000;
  gaze(activity.motion);
  if (!activityTimer) activityTimer = window.setInterval(tick, 35);
}

function render(view: GuestView): void {
  const changed = guest?.member.id !== view.member.id || guest?.member.skin !== view.member.skin;
  if (changed) {
    stopActivity();
    engine.setCatAppearance(view.member.skin, skins.find((skin) => skin.id === view.member.skin));
    engine.triggerWakeDemo();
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

async function boot(): Promise<void> {
  engine.showKeyBubbles = false;
  engine.setFpsCap(30);
  gaze(null);
  engine.start();
  pet.addEventListener('click', () => {
    if (guest?.connected) void emitTo('main', 'kuro-room-guest-pet', { slot, member: guest.member.id }).catch(() => {});
  });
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
        releaseKey();
        engine.playMultiplayerBurst();
      } else {
        engine.playMultiplayerPet();
      }
    }, options),
    listen('kuro-settings', () => void localize()),
  ]);
  void invoke<CatSkinConfig[]>('get_multiplayer_cats').then((next) => {
    skins = next;
    if (guest) engine.setCatAppearance(guest.member.skin, skins.find((skin) => skin.id === guest?.member.skin));
  }).catch(() => {});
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
