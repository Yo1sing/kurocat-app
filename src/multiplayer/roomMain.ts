import './room.css';
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { applyDomTranslations, setActiveLocale, t } from '../i18n';
import type { RoomControl, RoomView } from './desktopRoom';
import { addressFromEndpoint, endpointFromAddress, type ServerAddress } from './protocol';

const form = document.querySelector<HTMLFormElement>('#room-connect')!;
const host = document.querySelector<HTMLInputElement>('#room-host')!;
const port = document.querySelector<HTMLInputElement>('#room-port')!;
const secure = document.querySelector<HTMLInputElement>('#room-secure')!;
const key = document.querySelector<HTMLInputElement>('#room-key')!;
const active = document.querySelector<HTMLElement>('#room-active')!;
const members = document.querySelector<HTMLUListElement>('#room-members')!;
const status = document.querySelector<HTMLParagraphElement>('#room-status')!;
const cancel = document.querySelector<HTMLButtonElement>('#room-cancel')!;
const typing = document.querySelector<HTMLInputElement>('#room-typing')!;
const pointer = document.querySelector<HTMLInputElement>('#room-pointer')!;
const wake = document.querySelector<HTMLInputElement>('#room-wake')!;
const captureHint = document.querySelector<HTMLElement>('#room-capture-hint')!;
const endpointKey = 'kurocat.multiplayer.endpoint';
const defaultAddress = addressFromEndpoint(import.meta.env.VITE_KUROCAT_MULTIPLAYER_URL || '')
  ?? { host: '127.0.0.1', port: '8765', secure: secure.defaultChecked };
const errors = new Set(['invalid_endpoint', 'invalid_server_key', 'invalid_message', 'connection_failed',
  'room_full', 'session_ended', 'guest_window']);
let current: RoomView | null = null;
let savedAddress: ServerAddress = defaultAddress;

function send(control: RoomControl): void {
  void emitTo('main', 'kuro-room-control', control).catch(() => {});
}

function render(view: RoomView): void {
  const inRoom = view.status === 'active' || view.status === 'reconnecting';
  form.hidden = inRoom;
  active.hidden = !inRoom;
  cancel.hidden = view.status !== 'connecting';
  for (const field of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) {
    field.disabled = view.status !== 'idle';
  }
  if (inRoom) key.value = '';
  typing.checked = view.sharing.typing;
  pointer.checked = view.sharing.pointer;
  wake.checked = view.sharing.wake;
  typing.disabled = pointer.disabled = view.status !== 'active' || !view.captureSupported;
  wake.disabled = view.status !== 'active';
  captureHint.hidden = view.captureSupported;
  status.dataset.error = String(Boolean(view.error));
  status.textContent = view.error ? t(`multiplayer.${errors.has(view.error) ? view.error : 'connection_failed'}`)
    : view.status === 'idle' ? '' : t(`multiplayer.${view.status}`);
  members.setAttribute('aria-label', t('multiplayer.members'));
  const rows = view.members.map((member) => {
    const row = document.createElement('li');
    const suffix = member.id === view.you ? ` · ${t('multiplayer.you')}`
      : member.online ? '' : ` · ${t('multiplayer.offline')}`;
    row.textContent = `${t(`breeds.${member.skin}`)}${suffix}`;
    return row;
  });
  members.textContent = '';
  members.append(...rows);
}

function connect(): void {
  if (!form.reportValidity()) return;
  const address = { host: host.value.trim(), port: port.value.trim(), secure: secure.checked };
  const sameServer = address.host === savedAddress.host && address.port === savedAddress.port && address.secure === savedAddress.secure;
  const endpoint = endpointFromAddress({ ...address, path: sameServer ? savedAddress.path : undefined });
  if (endpoint) {
    savedAddress = { ...address, path: sameServer ? savedAddress.path : undefined };
    try { localStorage.setItem(endpointKey, endpoint); } catch { /* WebView storage is optional. */ }
  }
  send({ type: 'connect', endpoint: endpoint ?? '', serverKey: key.value.trim() });
}

async function localize(): Promise<void> {
  const locale = await invoke<string>('get_resolved_locale').catch(() => null);
  setActiveLocale('auto', locale);
  applyDomTranslations();
  if (current) render(current);
}

async function boot(): Promise<void> {
  try { savedAddress = addressFromEndpoint(localStorage.getItem(endpointKey) || '') ?? defaultAddress; }
  catch { /* Use the defaults when WebView storage is unavailable. */ }
  host.value = savedAddress.host;
  port.value = savedAddress.port;
  secure.checked = savedAddress.secure;
  form.addEventListener('submit', (event) => { event.preventDefault(); connect(); });
  document.querySelector('#room-leave')!.addEventListener('click', () => send({ type: 'leave' }));
  cancel.addEventListener('click', () => send({ type: 'leave' }));
  for (const option of [typing, pointer, wake]) {
    option.addEventListener('change', () => send({ type: 'sharing', sharing: { typing: typing.checked, pointer: pointer.checked, wake: wake.checked } }));
  }
  await listen<RoomView>('kuro-room-view', ({ payload }) => { current = payload; render(payload); }, { target: 'room' });
  await listen('kuro-settings', () => void localize());
  window.addEventListener('focus', () => send({ type: 'ready' }));
  send({ type: 'ready' });
  window.setTimeout(() => { if (!current) send({ type: 'ready' }); }, 1000);
  await localize();
}

void boot();
