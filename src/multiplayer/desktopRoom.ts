import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { isServerKey, normalizeEndpoint, roomSkin, type Activity, type Member, type RoomAction } from './protocol';
import { RoomClient, type RoomState } from './roomClient';

export interface Sharing {
  typing: boolean;
  pointer: boolean;
  wake: boolean;
}

export type RoomControl =
  | { type: 'ready' }
  | { type: 'connect'; endpoint: string; serverKey: string }
  | { type: 'leave' }
  | { type: 'sharing'; sharing: Sharing };

export interface RoomView extends RoomState {
  sharing: Sharing;
  captureSupported: boolean;
}

export interface GuestView { member: Member; connected: boolean }

interface LocalPet {
  skin: () => string;
  playPet: () => void;
  playBurst: () => void;
  isSleeping: () => boolean;
  wake: (direction: -1 | 1) => void;
}

function guestLabel(slot: number): string {
  return `room-guest-${slot}`;
}

const IDLE_ACTIVITY: Activity = { typing: 'idle', motion: null };
const SHARING_OFF: Sharing = { typing: false, pointer: false, wake: false };

export class DesktopRoom {
  private client = new RoomClient({
    sign: (serverKey) => invoke<string>('multiplayer_connection_proof', { serverKey }),
    skin: () => roomSkin(this.pet.skin()),
    state: () => this.onRoomChange(),
    activity: (actor, activity) => this.onActivity(actor, activity),
    action: (action) => this.onAction(action),
  });
  private guests = new Map<string, number>();
  private guestSync = Promise.resolve();
  private guestVersion = 0;
  private captureSync = Promise.resolve();
  private captureVersion = 0;
  private sampleVersion = 0;
  private captureSupported = false;
  private captureTyping = false;
  private capturePointer = false;
  private capabilityVersion = 0;
  private sharing = { ...SHARING_OFF };
  private privateInput = false;
  private lastActive = false;
  private polling = false;
  private activityTimer = 0;
  private wakeAfter = 0;
  private uiError = '';

  constructor(private readonly pet: LocalPet) {}

  async start(): Promise<void> {
    await Promise.all([
      listen<RoomControl>('kuro-room-control', ({ payload }) => this.control(payload), { target: 'main' }),
      listen<number>('kuro-room-guest-ready', ({ payload }) => this.publishGuest(payload), { target: 'main' }),
      listen<{ slot: number; member: string }>('kuro-room-guest-pet', ({ payload }) => {
        if (this.guests.get(payload.member) === payload.slot && this.client.state.status === 'active') {
          this.client.send({ type: 'pet', target: payload.member });
        }
      }, { target: 'main' }),
      listen<boolean>('kuro-privacy', ({ payload }) => {
        this.privateInput = payload;
        this.sampleVersion += 1;
        if (payload) this.lastActive = false;
      }),
    ]);
    this.updateSettings();
  }

  updateSettings(): void {
    const version = ++this.capabilityVersion;
    void invoke<boolean>('multiplayer_capture_supported').then((supported) => {
      if (version !== this.capabilityVersion) return;
      this.captureSupported = supported;
      if (!supported) {
        this.sharing.typing = false;
        this.sharing.pointer = false;
      }
      this.updateCapture();
      this.publishRoom();
    }).catch(() => {});
    this.syncSkin();
    if (this.guests.size) this.syncGuests();
  }

  private control(control: RoomControl): void {
    if (control.type === 'ready') {
      this.publishRoom();
      return;
    }
    if (control.type === 'leave') {
      this.client.stop();
      return;
    }
    if (control.type === 'sharing') {
      if (this.client.state.status !== 'active') return;
      this.sharing = {
        typing: this.captureSupported && control.sharing.typing === true,
        pointer: this.captureSupported && control.sharing.pointer === true,
        wake: control.sharing.wake === true,
      };
      this.updateCapture();
      this.publishRoom();
      return;
    }
    if (this.client.state.status !== 'idle') return;
    const endpoint = normalizeEndpoint(control.endpoint);
    const serverKey = control.serverKey.trim();
    this.uiError = !endpoint ? 'invalid_endpoint' : !isServerKey(serverKey) ? 'invalid_server_key' : '';
    if (!endpoint || this.uiError) {
      this.publishRoom();
      return;
    }
    this.client.open(endpoint, serverKey);
  }

  private onRoomChange(): void {
    const state = this.client.state;
    this.uiError = '';
    if (state.status === 'idle') {
      this.sharing = { ...SHARING_OFF };
      this.wakeAfter = 0;
    }
    if (state.status !== 'active') this.lastActive = false;
    this.syncSkin();
    this.updateCapture();
    const others = state.members.filter((member) => member.id !== state.you);
    const previous = new Map(this.guests);
    for (const id of this.guests.keys()) {
      if (!others.some((member) => member.id === id)) this.guests.delete(id);
    }
    for (const member of others) {
      if (this.guests.has(member.id)) continue;
      const slot = [0, 1, 2].find((candidate) => ![...this.guests.values()].includes(candidate));
      if (slot !== undefined) this.guests.set(member.id, slot);
    }
    for (const slot of this.guests.values()) this.publishGuest(slot);
    if (previous.size !== this.guests.size || [...previous].some(([id, slot]) => this.guests.get(id) !== slot)) {
      this.syncGuests();
    }
    this.publishRoom();
  }

  private publishRoom(): void {
    const state = this.client.state;
    const view: RoomView = { ...state, error: this.uiError || state.error, sharing: this.sharing, captureSupported: this.captureSupported };
    void emitTo('room', 'kuro-room-view', view).catch(() => {});
  }

  private syncSkin(): void {
    const state = this.client.state;
    if (state.status !== 'active') return;
    const skin = roomSkin(this.pet.skin());
    if (state.members.find((member) => member.id === state.you)?.skin !== skin) {
      this.client.send({ type: 'room.skin', skin });
    }
  }

  private publishGuest(slot: number): void {
    const state = this.client.state;
    const member = state.members.find((peer) => this.guests.get(peer.id) === slot);
    if (!member) return;
    const view: GuestView = { member, connected: state.status === 'active' && member.online };
    void emitTo(guestLabel(slot), 'kuro-room-guest-view', view).catch(() => {});
  }

  private syncGuests(): void {
    const version = ++this.guestVersion;
    this.guestSync = this.guestSync.then(async () => {
      if (version !== this.guestVersion) return;
      await invoke('sync_multiplayer_guests', { slots: [...this.guests.values()] });
      for (const slot of this.guests.values()) this.publishGuest(slot);
    }).catch(() => {
      this.uiError = 'guest_window';
      this.publishRoom();
    });
  }

  private updateCapture(): void {
    const active = this.client.state.status === 'active';
    const typing = active && this.sharing.typing;
    const pointer = active && this.sharing.pointer;
    if (typing === this.captureTyping && pointer === this.capturePointer) return;
    this.captureTyping = typing;
    this.capturePointer = pointer;
    const version = ++this.captureVersion;
    this.sampleVersion += 1;
    window.clearInterval(this.activityTimer);
    this.captureSync = this.captureSync.then(async () => {
      await invoke('configure_multiplayer_capture', { typing, pointer });
      if (version !== this.captureVersion) return;
      if (typing || pointer) {
        this.activityTimer = window.setInterval(() => void this.pollActivity(), 200);
      } else if (active && this.lastActive && !this.privateInput) {
        this.client.send({ type: 'activity', ...IDLE_ACTIVITY });
        this.lastActive = false;
      }
    }).catch(() => {});
  }

  private async pollActivity(): Promise<void> {
    if (this.polling || this.privateInput || this.client.state.status !== 'active') return;
    const version = this.sampleVersion;
    this.polling = true;
    try {
      const { typing, motion, burst } = await invoke<Activity & { burst: boolean }>('read_multiplayer_activity');
      if (version !== this.sampleVersion || this.privateInput || this.client.state.status !== 'active') return;
      const active = typing !== 'idle' || motion !== null;
      if (active || this.lastActive) {
        if (this.client.send({ type: 'activity', typing, motion })) this.lastActive = active;
      }
      if (burst && this.captureTyping) this.client.send({ type: 'typing_burst' });
    } catch {
      // The next fresh sample replaces a failed read.
    } finally {
      this.polling = false;
    }
  }

  private onActivity(actor: string, activity: Activity): void {
    const slot = this.guests.get(actor);
    if (slot === undefined || !this.client.state.members.some((member) => member.id === actor && member.online)) return;
    void emitTo(guestLabel(slot), 'kuro-room-guest-activity', { actor, activity }).catch(() => {});
  }

  private onAction(action: RoomAction): void {
    const state = this.client.state;
    if (!state.members.some((member) => member.id === action.actor && member.online)
      || !state.members.some((member) => member.id === action.target && member.online)) return;
    if (action.target === state.you) {
      if (!this.privateInput) {
        if (action.kind === 'pet') this.pet.playPet();
        else this.pet.playBurst();
      }
      return;
    }

    const slot = this.guests.get(action.target);
    if (slot === undefined) return;
    void emitTo(guestLabel(slot), 'kuro-room-guest-action', action).catch(() => {});
    if (action.kind === 'typing_burst' && this.sharing.wake && !this.privateInput
      && performance.now() >= this.wakeAfter && this.pet.isSleeping()) {
      this.wakeAfter = performance.now() + 30_000;
      void invoke<number>('multiplayer_guest_side', { slot }).then((side) => {
        if (this.sharing.wake && !this.privateInput && this.client.state.status === 'active'
          && this.client.state.you === state.you && this.pet.isSleeping()) this.pet.wake(side < 0 ? -1 : 1);
      }).catch(() => {});
    }
  }
}
