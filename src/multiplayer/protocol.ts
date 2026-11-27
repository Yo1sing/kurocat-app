export const VERSION = 2;
export const SUBPROTOCOL = 'kurocat-v2';
export const SKINS = ['black', 'ragdoll', 'orange-tabby', 'calico', 'tuxedo', 'siamese', 'dafeiyu'] as const;
export const TYPING_LEVELS = ['idle', 'slow', 'medium', 'fast'] as const;
export const DIRECTIONS = ['e', 'se', 's', 'sw', 'w', 'nw', 'n', 'ne'] as const;
export const STRENGTHS = ['low', 'medium', 'high'] as const;

export type Skin = typeof SKINS[number];
export type Typing = typeof TYPING_LEVELS[number];
export interface Motion { direction: typeof DIRECTIONS[number]; strength: typeof STRENGTHS[number] }
export interface Activity { typing: Typing; motion: Motion | null }
export interface Member { id: string; skin: Skin; online: boolean }

export type ClientMessage =
  | { type: 'connect'; skin: Skin; token?: string }
  | { type: 'disconnect' | 'ping' | 'typing_burst' }
  | { type: 'room.skin'; skin: Skin }
  | ({ type: 'activity' } & Activity)
  | { type: 'pet'; target: string };

export type RoomAction = { type: 'action'; id: number; kind: 'pet' | 'typing_burst'; actor: string; target: string };
export type ServerMessage =
  | { type: 'room.welcome'; you: string; token: string; members: Member[] }
  | { type: 'room.snapshot'; members: Member[] }
  | ({ type: 'activity'; actor: string } & Activity)
  | RoomAction
  | { type: 'error'; code: string }
  | { type: 'pong' };

export function isServerKey(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value);
}

export function roomSkin(value: string): Skin {
  return isSkin(value) ? value : 'black';
}

function isSkin(value: unknown): value is Skin {
  return SKINS.some((skin) => skin === value);
}

function isMemberId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9A-Za-z]{16}$/.test(value);
}

function isMember(value: unknown): value is Member {
  return isRecord(value) && isMemberId(value.id) && isSkin(value.skin) && typeof value.online === 'boolean';
}

function isMemberList(value: unknown): value is Member[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 4 && value.every(isMember)
    && new Set(value.map((member) => member.id)).size === value.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMotion(value: unknown): value is Motion | null {
  return value === null || (isRecord(value) && DIRECTIONS.some((direction) => direction === value.direction)
    && STRENGTHS.some((strength) => strength === value.strength));
}

export function decodeMessage(data: unknown): ServerMessage | null {
  if (typeof data !== 'string' || data.length > 4096) return null;
  let packet: unknown;
  try {
    packet = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(packet) || packet.v !== VERSION || !isRecord(packet.message)) return null;
  const message = packet.message;
  switch (message.type) {
    case 'room.welcome':
      if (isMemberId(message.you) && isMemberList(message.members)
        && message.members.some((member) => member.id === message.you && member.online)
        && typeof message.token === 'string' && /^[0-9A-Za-z]{40}$/.test(message.token)) {
        return { type: message.type, you: message.you, token: message.token, members: message.members };
      }
      break;
    case 'room.snapshot':
      if (isMemberList(message.members)) return { type: message.type, members: message.members };
      break;
    case 'activity': {
      const typing = TYPING_LEVELS.find((level) => level === message.typing);
      if (typing && isMemberId(message.actor) && isMotion(message.motion)) {
        return { type: message.type, actor: message.actor, typing, motion: message.motion };
      }
      break;
    }
    case 'action':
      if (typeof message.id === 'number' && Number.isSafeInteger(message.id) && message.id > 0
        && (message.kind === 'pet' || message.kind === 'typing_burst') && isMemberId(message.actor)
        && isMemberId(message.target) && (message.kind !== 'typing_burst' || message.actor === message.target)) {
        return { type: message.type, id: message.id, kind: message.kind, actor: message.actor, target: message.target };
      }
      break;
    case 'error':
      if (typeof message.code === 'string' && /^[a-z_]{1,40}$/.test(message.code)) return { type: message.type, code: message.code };
      break;
    case 'pong': return { type: message.type };
  }
  return null;
}

export interface ServerAddress {
  host: string;
  port: string;
  secure: boolean;
  path?: string;
}

export function endpointFromAddress({ host, port, secure, path = '/ws' }: ServerAddress): string | null {
  const address = host.trim();
  const portText = port.trim();
  if (!address || /[\s\\/@?#%]/.test(address) || !/^\d{1,5}$/.test(portText)) return null;
  const portNumber = Number(portText);
  if (portNumber < 1 || portNumber > 65535) return null;

  const hostname = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
  return normalizeEndpoint(`${secure ? 'wss' : 'ws'}://${hostname}:${portNumber}${path}`);
}

export function addressFromEndpoint(value: string): ServerAddress | null {
  const endpoint = normalizeEndpoint(value);
  if (!endpoint) return null;
  const url = new URL(endpoint);
  const secure = url.protocol === 'wss:';
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port || (secure ? '443' : '80'),
    secure,
    path: url.pathname,
  };
}

export function normalizeEndpoint(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && isLocalAddress(url.hostname))) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname === '/') url.pathname = '/ws';
  return url.href;
}

function isLocalAddress(host: string): boolean {
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.local')) return true;
  if (/^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)) return true;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 169 && second === 254);
}
