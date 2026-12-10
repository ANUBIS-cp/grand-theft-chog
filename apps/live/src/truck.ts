import {
  BAGS,
  HEAD_START,
  LOCK_MIN_MS,
  TRUCK,
  TRUCK_PARKED_MS,
  doorAt,
  dropBag,
  getawayTime,
  liveRoute,
  newTruck,
  placeOf,
  poseAt,
  rearOf,
  seeded,
  slam,
  slide,
  spawnCops,
  stepBags,
  stepCops,
  stepTruck,
  truckDue,
  truckSeason,
  truckSlot,
  type Bag,
  type Cop,
  type Place,
  type Truck,
} from '@chog-city/game/city';
import { signInternal } from '@chog-city/server/ticket';
import { segmentGap } from './hunts.ts';

// The winter cash truck, live (December, see packages/game/src/city/truck.ts): every 3 hours one armoured truck
// drives through the city for about ten minutes, the same truck for everyone. Holders catch it at a corner,
// jump on the back and pick the lock (on their own screen); the first to open it stops it, and its twelve bags
// spill onto the street for anyone to grab. The guards climb out and chase whoever is carrying, and every bag
// carried home pays $125 of new cash into that Chog's gang vault. This server is the referee: it drives the
// truck, says who's on it, who picked up which bag and who got home, and tells the web app, signed.

const WEB = process.env.WEB_INTERNAL_URL ?? 'http://127.0.0.1:3000';
/** TRUCK_TEST=n: a truck every n minutes, for local testing (never set on the real server). */
const TEST_EVERY = Number(process.env.TRUCK_TEST ?? 0) * 60_000;
/** Too late to start: a server that comes back this long after a truck was due skips it. */
const LATE_MS = 20 * 60_000;
/** How far from the back doors a jump still counts: the truck moves half a tile a tick, and you lag a tick. */
const JUMP_SLACK = 0.9;
/** Off the truck and out of the city this long (ms): the bags you carried are lost. */
const GONE_MS = 10_000;

export interface Robber {
  id: number;
  chog: number | null;
  name: string;
  gang: string | null;
  x: number;
  y: number;
  jail: number | null;
}

interface Live {
  slot: number;
  t: Truck;
  rand: () => number;
  /** Who is riding on the back (player id: when they got on). */
  riders: Map<number, number>;
  /** The back doors are open (somebody picked the lock). */
  opened: boolean;
  bags: Bag[];
  dropped: number;
  dropWait: number;
  stoppedAt: number | null;
  guards: Cop[];
  guardsAt: number;
  /** Where the back doors were last tick (for a jump that lagged a tick). */
  lastRear: { x: number; y: number };
}

interface Carrier {
  slot: number;
  /** This Chog's first, second... trip home off this truck (each pays once). */
  trip: number;
  player: number;
  chog: number;
  name: string;
  gang: string;
  bags: number;
  home: { x: number; y: number };
  until: number;
  goneAt: number | null;
}

let live: Live | null = null;
/** The last truck that has been and gone (so a server restart doesn't send it round again). */
let doneSlot = -1;
const carriers = new Map<number, Carrier>();
const lastAt = new Map<number, { x: number; y: number }>();
let nextGuard = -700_000;
/** Trips home so far, by truck and Chog. */
const trips = new Map<string, number>();
/** Trucks the web app has been asked about: robbed already (before a restart), or free to come. */
const asked = new Map<number, 'asking' | 'robbed' | 'ok'>();

/** Was this truck robbed already? (A restarted server forgets; the web app's hauls don't.) */
function askRobbed(slot: number) {
  asked.set(slot, 'asking');
  fetch(`${WEB}/api/city/truck?slot=${slot}`, { cache: 'no-store' })
    .then((r) => r.json() as Promise<{ robbed?: boolean }>)
    .then((d) => asked.set(slot, d.robbed ? 'robbed' : 'ok'))
    // The web app not answering shouldn't cancel the truck: one truck still never pays more than its 12 bags.
    .catch(() => asked.set(slot, 'ok'));
}

function schedule(now: number) {
  if (TEST_EVERY) {
    const slot = Math.floor(now / TEST_EVERY);
    return { slot, due: slot * TEST_EVERY, on: true };
  }
  const slot = truckSlot(now);
  return { slot, due: truckDue(slot), on: truckSeason(slot) };
}

const STATE = { driving: 0, braking: 1, stopped: 2, gone: 3 } as const;

/** Everything about the truck now, for someone who just walked into the city (null when there's none). */
export function truckHello() {
  if (!live) return null;
  return {
    t: 'tk',
    slot: live.slot,
    s: live.t.s,
    v: live.t.v,
    st: STATE[live.t.state],
    opened: live.opened,
    riders: [...live.riders.keys()],
    guards: live.guards.map((k) => ({ id: k.id, chog: k.chog })),
    carriers: [...carriers.values()]
      .filter((c) => c.slot === live!.slot)
      .map((c) => ({ id: c.player, chog: c.chog, n: c.bags })),
    bags: bagList(),
  };
}

/** The truck for the ten-a-second picture: its number, where along its route, speed, state and lean. */
export function truckTick(): number[] | null {
  if (!live) return null;
  const t = live.t;
  return [live.slot, Math.round(t.s * 100), Math.round(t.v * 100), STATE[t.state], Math.round(t.turning * 100)];
}

/** The bags on the street: id, x, y and how they're sliding (hundredths of a tile). */
export function bagList(): number[] {
  const d: number[] = [];
  for (const b of live?.bags ?? [])
    d.push(b.id, Math.round(b.x * 100), Math.round(b.y * 100), Math.round(b.vx * 100), Math.round(b.vy * 100));
  return d;
}

/** The truck's guards for the ten-a-second picture, as in the people list. */
export function truckGuardPositions(): number[] {
  const d: number[] = [];
  for (const k of live?.guards ?? [])
    d.push(k.id, Math.round(k.x * 100), Math.round(k.y * 100), (k.face < 0 ? 1 : 0) | (k.moving ? 2 : 0));
  return d;
}

/** Riding on the back: the truck carries you, so your own moves don't count. */
export const ridingTruck = (id: number) => !!live?.riders.has(id);

const jailed = (p: Robber, now: number) => p.jail !== null && p.jail > now;
const rear = (l: Live) => rearOf(poseAt(l.t.route, l.t.s));

/**
 * A player's truck message: 'tk-on' (jump on the back), 'tk-open' (picked the lock), 'tk-off' (missed twice
 * and fell off). `tell` answers just them; `fix` moves them (off the back of the truck).
 */
export function truckMsg(
  p: Robber,
  kind: unknown,
  now: number,
  tell: (msg: unknown) => void,
  fix: (x: number, y: number) => void,
  broadcast: (msg: unknown) => void,
) {
  const l = live;
  if (kind === 'tk-on') {
    const no = (why: string) => tell({ t: 'tk-no', why });
    if (!l || l.t.state !== 'driving') return no('gone');
    if (l.opened) return no('opened');
    if (p.chog === null || p.gang === null) return no('no-chog');
    if (jailed(p, now)) return no('jail');
    if (l.riders.has(p.id)) return;
    const r = rear(l);
    const d = Math.min(Math.hypot(p.x - r.x, p.y - r.y), Math.hypot(p.x - l.lastRear.x, p.y - l.lastRear.y));
    if (d > TRUCK.grab + JUMP_SLACK) return no('far');
    l.riders.set(p.id, now);
    p.x = r.x;
    p.y = r.y;
    broadcast({ t: 'tk-on', id: p.id });
  } else if (kind === 'tk-open') {
    const since = l?.riders.get(p.id);
    if (!l || since === undefined || l.opened || l.t.state !== 'driving') return;
    // Faster than anyone could pick three pins: not believed.
    if (now - since < LOCK_MIN_MS) return;
    l.opened = true;
    slam(l.t);
    broadcast({ t: 'tk-open', id: p.id, chog: p.chog, name: p.name, gang: p.gang });
    // Everyone on the back lands on the road behind it, ready to grab.
    const pose = poseAt(l.t.route, l.t.s);
    const back = rearOf(pose);
    for (const id of l.riders.keys()) offTheBack(id, back, -pose.hx * 0.9, -pose.hy * 0.9);
    l.riders.clear();
  } else if (kind === 'tk-off') {
    if (!l || !l.riders.has(p.id)) return;
    l.riders.delete(p.id);
    const pose = poseAt(l.t.route, l.t.s);
    const back = rearOf(pose);
    // Off the back and into the snow, a step to the side of the lane.
    const at = slide(back.x, back.y, -pose.hx * 1.2 + -pose.hy * 0.8, -pose.hy * 1.2 + pose.hx * 0.8);
    p.x = at.x;
    p.y = at.y;
    fix(at.x, at.y);
    broadcast({ t: 'tk-off', id: p.id });
  }

  function offTheBack(id: number, back: { x: number; y: number }, dx: number, dy: number) {
    const at = slide(back.x, back.y, dx, dy);
    if (id === p.id) {
      p.x = at.x;
      p.y = at.y;
      fix(at.x, at.y);
    } else moves.push({ id, ...at });
  }
}

/** Riders other than the one who opened the doors, to put down on the road on the next tick. */
const moves: { id: number; x: number; y: number }[] = [];

async function report(c: Carrier, now: number) {
  const body = JSON.stringify({ slot: c.slot, chog: c.chog, trip: c.trip, gang: c.gang, bags: c.bags, at: now });
  for (let tryNo = 0; tryNo < 3; tryNo++) {
    try {
      const res = await fetch(`${WEB}/api/city/truck`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-city-mac': signInternal(body) },
        body,
      });
      if (res.ok || res.status === 409 || res.status === 400) {
        const paid = ((await res.json().catch(() => null)) as { paid?: number; error?: string } | null) ?? {};
        console.log(
          `truck ${c.slot}: Chog ${c.chog} (${c.gang}) trip ${c.trip}, ${c.bags} bags home, paid ${paid.paid ?? paid.error}`,
        );
        return;
      }
    } catch {
      /* try again */
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  console.error('truck: haul not reported', c.slot, c.chog, c.bags);
}

function finish(c: Carrier, outcome: 'home' | 'caught' | 'time', now: number, broadcast: (m: unknown) => void) {
  carriers.delete(c.chog);
  if (outcome === 'home') void report(c, now);
  broadcast({
    t: 'tk-end',
    id: c.player,
    chog: c.chog,
    name: c.name,
    gang: c.gang,
    outcome,
    bags: c.bags,
    cash: outcome === 'home' ? c.bags * BAGS.cash : 0,
  });
}

/** One tick of the cash truck: it comes, drives, is robbed, the bags spill, the guards chase, hauls get home. */
export function stepTruckLive(
  dt: number,
  now: number,
  players: Map<number, Robber>,
  broadcast: (msg: unknown) => void,
  fix: (id: number, x: number, y: number) => void,
) {
  // A truck due: it rolls in (a server that just came back picks it up where it would be by now).
  const due = schedule(now);
  const fresh = due.on && !live && due.slot !== doneSlot && now >= due.due && now - due.due < LATE_MS;
  if (fresh && !asked.has(due.slot)) askRobbed(due.slot);
  if (fresh && asked.get(due.slot) === 'robbed') doneSlot = due.slot;
  else if (fresh && asked.get(due.slot) === 'ok') {
    // Forget older trucks' trips and answers (one truck at a time, so this stays a handful).
    for (const k of trips.keys()) if (Number(k.split(':')[0]) < due.slot - 1) trips.delete(k);
    for (const k of asked.keys()) if (k < due.slot - 1) asked.delete(k);
    const t = newTruck(liveRoute(due.slot));
    for (let ms = due.due; ms + 100 <= now && t.state === 'driving'; ms += 100) stepTruck(t, 0.1);
    if (t.state === 'gone') doneSlot = due.slot;
    else {
      live = {
        slot: due.slot,
        t,
        rand: seeded(due.slot * 31 + 5),
        riders: new Map(),
        opened: false,
        bags: [],
        dropped: 0,
        dropWait: 0,
        stoppedAt: null,
        guards: [],
        guardsAt: 0,
        lastRear: rearOf(poseAt(t.route, t.s)),
      };
      broadcast(truckHello());
    }
  }

  for (const m of moves.splice(0)) {
    const p = players.get(m.id);
    if (!p) continue;
    p.x = m.x;
    p.y = m.y;
    fix(m.id, m.x, m.y);
  }

  const l = live;
  if (l) {
    l.lastRear = rear(l);
    stepTruck(l.t, dt);
    const back = rear(l);
    // Riders go where the truck goes; one who left the city is off it.
    for (const id of [...l.riders.keys()]) {
      const p = players.get(id);
      if (!p) {
        l.riders.delete(id);
        broadcast({ t: 'tk-off', id });
        continue;
      }
      p.x = back.x;
      p.y = back.y;
    }
    // Driven out of town without anyone getting in: everyone still on the back hops off at the edge.
    if (l.t.state === 'gone' && !l.opened) {
      for (const id of l.riders.keys()) {
        const p = players.get(id);
        if (!p) continue;
        const at = slide(back.x, back.y, 0, 0);
        fix(id, at.x, at.y);
        broadcast({ t: 'tk-off', id });
      }
      l.riders.clear();
      broadcast({ t: 'tk-gone', slot: l.slot, robbed: false });
      doneSlot = l.slot;
      live = null;
    }
  }

  if (l && live && l.opened) {
    // The doors are open: bags tumble out while it brakes (and a few more once it's stopped).
    l.dropWait -= dt;
    if (l.dropped < BAGS.count && l.dropWait <= 0) {
      l.bags.push(dropBag(l.t, l.dropped++, l.rand));
      l.dropWait = BAGS.every;
    }
    stepBags(l.bags, dt);
    // Stopped: the guards climb out of the cab, on the driver's side.
    if (l.t.state === 'stopped' && l.stoppedAt === null) {
      l.stoppedAt = now;
      const pose = poseAt(l.t.route, l.t.s);
      const cab = {
        id: 'truck',
        kind: 'plaza',
        x: pose.x,
        y: pose.y,
        w: 1,
        h: 1,
        door: {
          x: pose.x + pose.hx * 0.7 + pose.hy * (TRUCK.width / 2 + 0.55),
          y: pose.y + pose.hy * 0.7 - pose.hx * (TRUCK.width / 2 + 0.55),
        },
      } as Place;
      l.guards = spawnCops(cab, cab.door, 1, l.rand, nextGuard);
      nextGuard -= l.guards.length;
      l.guardsAt = now;
      broadcast({ t: 'tk-guards', cops: l.guards.map((k) => ({ id: k.id, chog: k.chog })) });
    }
    // Whoever reaches a bag first takes it (anywhere along the way they ran this tick).
    for (const p of players.values()) {
      if (p.chog === null || p.gang === null || jailed(p, now) || l.riders.has(p.id)) continue;
      const from = lastAt.get(p.id);
      const a = from && Math.hypot(p.x - from.x, p.y - from.y) <= 2.5 ? from : p;
      for (const b of [...l.bags]) {
        if (b.age <= 0.35 || segmentGap(a.x, a.y, p.x, p.y, b.x, b.y) > BAGS.grab + 0.15) continue;
        l.bags.splice(l.bags.indexOf(b), 1);
        let c = carriers.get(p.chog);
        if (!c || c.slot !== l.slot) {
          const home = placeOf(p.gang)?.door ?? { x: p.x, y: p.y };
          const key = `${l.slot}:${p.chog}`;
          trips.set(key, (trips.get(key) ?? 0) + 1);
          c = {
            slot: l.slot,
            trip: trips.get(key)!,
            player: p.id,
            chog: p.chog,
            name: p.name,
            gang: p.gang,
            bags: 0,
            home,
            until: now + getawayTime(p, home) + 8000,
            goneAt: null,
          };
          carriers.set(p.chog, c);
        }
        c.bags++;
        c.player = p.id;
        broadcast({ t: 'tk-bag', bag: b.id, id: p.id, chog: p.chog, n: c.bags });
      }
    }
  }

  // The carriers: home with the bags, caught by the guards, out of time, or gone from the city.
  const running = [...carriers.values()];
  const at = new Map<number, Robber>();
  for (const c of running) {
    const p = [...players.values()].find((x) => x.chog === c.chog);
    if (!p) {
      c.goneAt ??= now;
      if (now - c.goneAt > GONE_MS) finish(c, 'caught', now, broadcast);
      continue;
    }
    c.goneAt = null;
    c.player = p.id;
    if (doorAt(p.x, p.y)?.id === c.gang) finish(c, 'home', now, broadcast);
    else if (now > c.until) finish(c, 'time', now, broadcast);
    else at.set(c.chog, p);
  }
  // The guards give you the same head start as a vault getaway, then each runs at the nearest carrier.
  if (live && live.guards.length && now - live.guardsAt > HEAD_START * 1000) {
    for (const k of live.guards) {
      let best: Carrier | null = null;
      let bestD = Infinity;
      for (const c of carriers.values()) {
        const p = at.get(c.chog);
        if (!p) continue;
        const d = Math.hypot(p.x - k.x, p.y - k.y);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (!best) {
        k.moving = false;
        continue;
      }
      if (stepCops([k], at.get(best.chog)!, best.home, dt)) {
        finish(best, 'caught', now, broadcast);
        at.delete(best.chog);
      }
    }
  }

  // Robbed and empty (or standing long enough): the truck and its guards leave once nobody is carrying.
  if (live && live.opened && live.stoppedAt !== null) {
    const l2 = live;
    const empty = l2.dropped >= BAGS.count && l2.bags.length === 0;
    const late = now - live.stoppedAt > TRUCK_PARKED_MS;
    if (!empty && late) l2.bags = [];
    const busy = [...carriers.values()].some((c) => c.slot === l2.slot);
    if ((empty || late) && !busy) {
      broadcast({ t: 'tk-gone', slot: l2.slot, robbed: true });
      doneSlot = l2.slot;
      live = null;
    }
  }

  const here = new Set<number>();
  for (const p of players.values()) {
    lastAt.set(p.id, { x: p.x, y: p.y });
    here.add(p.id);
  }
  for (const id of lastAt.keys()) if (!here.has(id)) lastAt.delete(id);
}

/** The bags a Chog is carrying off the truck (so it can't start something else meanwhile). */
export const carryingFor = (chog: number) => carriers.get(chog)?.bags ?? 0;
