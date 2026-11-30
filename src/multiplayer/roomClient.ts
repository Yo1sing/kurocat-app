import { decodeMessage, SUBPROTOCOL, VERSION, type ClientMessage, type Member, type RoomAction, type Activity, type Skin } from './protocol';

export type Status = 'idle' | 'connecting' | 'active' | 'reconnecting';
export interface RoomState {
  status: Status;
  error: string;
  you: string;
  members: Member[];
}

export class RoomClient {
  state: RoomState = { status: 'idle', error: '', you: '', members: [] };
  private socket: WebSocket | null = null;
  private endpoint = '';
  private serverKey = '';
  private attempt = 0;
  private token = '';
  private sentSkin: Skin | null = null;
  private handshakeTimer = 0;
  private reconnectTimer = 0;
  private heartbeatTimer = 0;
  private resumeUntil = 0;
  private lastIncoming = 0;
  private lastActionId = 0;

  constructor(private readonly events: {
    sign: (key: string) => Promise<string>;
    skin: () => Skin;
    state: () => void;
    activity: (actor: string, activity: Activity) => void;
    action: (action: RoomAction) => void;
  }) {}

  open(endpoint: string, serverKey: string): void {
    this.stop();
    this.endpoint = endpoint;
    this.serverKey = serverKey;
    this.state.status = 'connecting';
    this.events.state();
    void this.connect();
  }

  stop(error = ''): void {
    if (this.state.status === 'active') this.send({ type: 'disconnect' });
    this.attempt += 1;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.endpoint = '';
    this.serverKey = '';
    this.token = '';
    this.sentSkin = null;
    this.resumeUntil = 0;
    this.lastActionId = 0;
    this.state = { status: 'idle', error, you: '', members: [] };
    this.events.state();
  }

  send(message: ClientMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 2048) return false;
    this.socket.send(JSON.stringify({ v: VERSION, message }));
    return true;
  }

  syncSkin(): void {
    if (this.state.status !== 'active') return;
    const skin = this.events.skin();
    if (skin !== this.sentSkin && this.send({ type: 'room.skin', skin })) this.sentSkin = skin;
  }

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;
    let socket: WebSocket;
    try {
      const proof = await this.events.sign(this.serverKey);
      if (attempt !== this.attempt) return;
      socket = new WebSocket(this.endpoint, [SUBPROTOCOL, proof]);
    } catch {
      if (attempt === this.attempt) this.disconnected();
      return;
    }
    this.socket = socket;
    this.handshakeTimer = window.setTimeout(() => {
      if (this.socket === socket) this.dropSocket(socket);
    }, 5500);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      if (socket.protocol !== SUBPROTOCOL) {
        this.stop('invalid_message');
        return;
      }
      const skin = this.events.skin();
      if (this.send({ type: 'connect', skin, token: this.token || undefined })) this.sentSkin = skin;
    };
    socket.onclose = () => {
      if (this.socket === socket) this.dropSocket(socket);
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      const message = decodeMessage(event.data);
      if (!message) {
        this.stop('invalid_message');
        return;
      }
      this.lastIncoming = performance.now();
      if (message.type === 'room.welcome') {
        if (this.state.status === 'active') return;
        if (message.you !== this.state.you) this.lastActionId = 0;
        window.clearTimeout(this.handshakeTimer);
        this.resumeUntil = 0;
        this.token = message.token;
        this.state = { status: 'active', error: '', you: message.you, members: message.members };
        this.syncSkin();
        this.startHeartbeat(socket);
        this.events.state();
        return;
      }
      if (message.type === 'error') {
        if (this.state.status === 'reconnecting' && message.code === 'still_connected') {
          this.dropSocket(socket);
        } else if (this.state.status !== 'active') {
          this.stop(message.code);
        }
        return;
      }
      if (this.state.status !== 'active') return;
      switch (message.type) {
        case 'room.snapshot':
          if (!message.members.some((member) => member.id === this.state.you && member.online)) {
          this.stop('session_ended');
            return;
          }
          this.state.members = message.members;
          this.events.state();
          break;
        case 'activity':
          this.events.activity(message.actor, { typing: message.typing, motion: message.motion });
          break;
        case 'action':
          if (message.id > this.lastActionId) {
            this.lastActionId = message.id;
            this.events.action(message);
          }
          break;
      }
    };
  }

  private dropSocket(socket: WebSocket): void {
    this.socket = null;
    socket.close();
    this.clearTimers();
    this.disconnected();
  }

  private disconnected(): void {
    if (!this.token) {
      this.stop('connection_failed');
      return;
    }
    const now = performance.now();
    if (!this.resumeUntil) this.resumeUntil = now + 30_000;
    if (now >= this.resumeUntil) {
      this.stop('session_ended');
      return;
    }
    this.state.status = 'reconnecting';
    this.events.state();
    this.reconnectTimer = window.setTimeout(() => {
      void this.connect();
    }, 1400 + Math.random() * 600);
  }

  private startHeartbeat(socket: WebSocket): void {
    this.heartbeatTimer = window.setInterval(() => {
      if (this.socket !== socket) return;
      if (performance.now() - this.lastIncoming > 11_000) this.dropSocket(socket);
      else {
        this.syncSkin();
        this.send({ type: 'ping' });
      }
    }, 4000);
  }

  private clearTimers(): void {
    window.clearTimeout(this.handshakeTimer);
    window.clearTimeout(this.reconnectTimer);
    window.clearInterval(this.heartbeatTimer);
  }
}
