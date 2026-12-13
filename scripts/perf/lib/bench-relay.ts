// @ts-nocheck
/**
 * In-process NIP-01 relay for the startup benchmark and its data seeder.
 *
 * - Real WebSocket server (the app's NostrRelay code runs unmodified).
 * - Replaceable / parameterized-replaceable / ephemeral semantics, so the
 *   app's CRDT sync snapshots (kind 30078) behave as on a real relay.
 * - Network shaping per profile: a connect delay (DNS + TCP + TLS on a mobile
 *   link) and a round-trip delay applied to every client message, plus a
 *   'dead' profile that accepts the TCP connection and never answers.
 * - The event store can be saved to and loaded from JSON, so every benchmark
 *   run starts from the same relay contents the seeded profile was built with.
 */
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {matchFilter} from 'nostr-tools/filter';

const require = createRequire(import.meta.url);
// `ws` is only a transitive dependency (pnpm keeps it in the private hoist).
const {WebSocketServer} = require(join(process.cwd(), 'node_modules/.pnpm/node_modules/ws'));

export type NetworkProfile = {
  name: string;
  /** Delay before the WebSocket upgrade completes (DNS + TCP + TLS). */
  connectMs: number;
  /** Delay added to every client message before it is processed and answered. */
  rttMs: number;
  /** Accept the socket but never complete the upgrade (black-holed relay). */
  dead?: boolean;
};

export const NETWORK_PROFILES: Record<string, NetworkProfile> = {
  // Same machine: the floor. Shows CPU-bound boot cost only.
  'lan': {name: 'lan', connectMs: 0, rttMs: 0},
  // Typical good 4G: ~3 RTT handshake, 120ms RTT.
  '4g': {name: '4g', connectMs: 450, rttMs: 120},
  // Congested / weak signal mobile link.
  '3g': {name: '3g', connectMs: 1500, rttMs: 450},
  // Relay unreachable (captive portal, blocked port, dead relay host).
  'dead': {name: 'dead', connectMs: 0, rttMs: 0, dead: true}
};

type NostrEvent = {id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string};

function isReplaceable(kind: number) {
  return kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000);
}
function isParamReplaceable(kind: number) {
  return kind >= 30000 && kind < 40000;
}
function isEphemeral(kind: number) {
  return kind >= 20000 && kind < 30000;
}
function dTag(event: NostrEvent) {
  return event.tags.find((t) => t[0] === 'd')?.[1] ?? '';
}

export class BenchRelay {
  private pendingSockets = new Set<any>();
  public url = '';
  public port = 0;
  private profile: NetworkProfile;
  private events = new Map<string, NostrEvent>();
  private replaceableIndex = new Map<string, string>();
  private subscriptions = new Map<any, Map<string, any[]>>();
  private httpServer: any;
  private wss: any;
  public stats = {connections: 0, reqs: 0, published: 0};

  constructor(profile: NetworkProfile = NETWORK_PROFILES.lan) {
    this.profile = profile;
  }

  setProfile(profile: NetworkProfile) {
    this.profile = profile;
  }

  async start(port = 7788, host = '127.0.0.1'): Promise<void> {
    this.wss = new WebSocketServer({noServer: true, maxPayload: 16 * 1024 * 1024});
    this.httpServer = createServer((req, res) => {
      // NIP-11 info document.
      res.writeHead(200, {'content-type': 'application/nostr+json', 'access-control-allow-origin': '*'});
      res.end(JSON.stringify({name: 'bench relay', supported_nips: [1, 11, 40], software: 'phantomchat-bench'}));
    });
    this.httpServer.on('upgrade', (req, socket, head) => {
      // Upgrading sockets leave the HTTP server's connection tracking, so
      // stop() has to destroy the ones still waiting itself (a black-holed
      // socket would otherwise keep httpServer.close() pending forever).
      this.pendingSockets.add(socket);
      socket.on('close', () => this.pendingSockets.delete(socket));
      socket.on('error', () => {});
      if(this.profile.dead) {
        // Black hole: keep the TCP socket open, never answer the upgrade.
        return;
      }
      const accept = () => {
        this.pendingSockets.delete(socket);
        if(socket.destroyed) return;
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
      };
      if(this.profile.connectMs > 0) setTimeout(accept, this.profile.connectMs);
      else accept();
    });
    await new Promise<void>((resolve) => this.httpServer.listen(port, host, resolve));
    this.port = this.httpServer.address().port;
    this.url = `ws://${host}:${this.port}`;
  }

  async stop(): Promise<void> {
    for(const client of this.wss?.clients ?? []) client.terminate();
    for(const socket of this.pendingSockets) socket.destroy();
    this.pendingSockets.clear();
    this.httpServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => this.httpServer ? this.httpServer.close(() => resolve()) : resolve());
  }

  get size() {
    return this.events.size;
  }

  allEvents(): NostrEvent[] {
    return [...this.events.values()];
  }

  save(file: string) {
    writeFileSync(file, JSON.stringify(this.allEvents()));
  }

  load(file: string) {
    const list: NostrEvent[] = JSON.parse(readFileSync(file, 'utf8'));
    for(const event of list) this.store(event);
  }

  /** Add events as if published by a client (stored + pushed to live subs). */
  inject(events: NostrEvent[]) {
    for(const event of events) {
      if(this.store(event)) this.broadcast(event);
    }
  }

  private store(event: NostrEvent): boolean {
    if(this.events.has(event.id)) return false;
    if(isEphemeral(event.kind)) return true;
    let key: string | undefined;
    if(isReplaceable(event.kind)) key = `${event.kind}:${event.pubkey}`;
    else if(isParamReplaceable(event.kind)) key = `${event.kind}:${event.pubkey}:${dTag(event)}`;
    if(key) {
      const prevId = this.replaceableIndex.get(key);
      const prev = prevId && this.events.get(prevId);
      if(prev && (prev.created_at > event.created_at || (prev.created_at === event.created_at && prev.id < event.id))) {
        return false;
      }
      if(prevId) this.events.delete(prevId);
      this.replaceableIndex.set(key, event.id);
    }
    this.events.set(event.id, event);
    return true;
  }

  private send(ws: any, msg: any[]) {
    if(ws.readyState !== 1) return;
    const payload = JSON.stringify(msg);
    // Half the round trip on the way back.
    const delay = this.profile.rttMs / 2;
    if(delay > 0) setTimeout(() => ws.readyState === 1 && ws.send(payload), delay);
    else ws.send(payload);
  }

  private broadcast(event: NostrEvent) {
    for(const [client, subs] of this.subscriptions) {
      for(const [subId, filters] of subs) {
        if(filters.some((f) => matchFilter(f, event))) this.send(client, ['EVENT', subId, event]);
      }
    }
  }

  private query(filters: any[]): NostrEvent[] {
    const out = new Map<string, NostrEvent>();
    for(const filter of filters) {
      let matched: NostrEvent[] = [];
      if(Array.isArray(filter.ids)) {
        for(const id of filter.ids) {
          const event = this.events.get(id);
          if(event && matchFilter(filter, event)) matched.push(event);
        }
      } else {
        for(const event of this.events.values()) {
          if(matchFilter(filter, event)) matched.push(event);
        }
      }
      matched.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
      if(typeof filter.limit === 'number') matched = matched.slice(0, Math.max(0, filter.limit));
      for(const event of matched) out.set(event.id, event);
    }
    return [...out.values()].sort((a, b) => b.created_at - a.created_at);
  }

  private onConnection(ws: any) {
    this.stats.connections++;
    this.subscriptions.set(ws, new Map());
    ws.on('close', () => this.subscriptions.delete(ws));
    ws.on('error', () => {});
    ws.on('message', (raw: any) => {
      const handle = () => this.onMessage(ws, String(raw));
      // Half the round trip on the way in.
      const delay = this.profile.rttMs / 2;
      if(delay > 0) setTimeout(handle, delay);
      else handle();
    });
  }

  private onMessage(ws: any, raw: string) {
    let msg: any[];
    try {
      msg = JSON.parse(raw);
    } catch{
      return;
    }
    if(!Array.isArray(msg)) return;
    const [type, ...rest] = msg;
    if(type === 'EVENT') {
      const event = rest[0] as NostrEvent;
      if(!event?.id) return;
      this.stats.published++;
      const fresh = this.store(event);
      this.send(ws, ['OK', event.id, true, fresh ? '' : 'duplicate:']);
      if(fresh) this.broadcast(event);
    } else if(type === 'REQ') {
      const [subId, ...filters] = rest;
      this.stats.reqs++;
      const subs = this.subscriptions.get(ws);
      if(!subs) return;
      subs.set(subId, filters);
      for(const event of this.query(filters)) this.send(ws, ['EVENT', subId, event]);
      this.send(ws, ['EOSE', subId]);
    } else if(type === 'CLOSE') {
      this.subscriptions.get(ws)?.delete(rest[0]);
    } else if(type === 'COUNT') {
      const [subId, ...filters] = rest;
      this.send(ws, ['COUNT', subId, {count: this.query(filters).length}]);
    }
  }
}
