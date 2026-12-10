'use client';
import type { GangId } from '@chog-city/data';
import {
  CITY,
  Ground,
  HEAD_START,
  WALK_SPEED,
  doorAt,
  getawayTime,
  groundAt,
  inPen,
  newWalker,
  placeOf,
  PUMPKIN_GRAB,
  hopAway,
  pumpkinSpots,
  rng,
  route,
  seeded,
  slide,
  slideInPen,
  smooth,
  spawnCops,
  spawnPatrol,
  standable,
  stepCops,
  stepPatrol,
  stepWalker,
  BAGS,
  LOCK_MIN_MS,
  TRUCK,
  carrySpeed,
  dropBag,
  newTruck,
  poseAt,
  previewRoute,
  rearOf,
  slam,
  stepBags,
  stepTruck,
  type Bag,
  type Cop,
  type PatrolCar,
  type Place,
  type Truck,
  type Walker,
} from '@chog-city/game/city';
import { X } from '@phosphor-icons/react';
import { Sound } from '@/components/heist/sound';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { GANG_COLOR } from '@/lib/theme';
import { CityArt } from './art';
import { Halloween } from './halloween';
import { CityRenderer, type Board, type Emote, type Person, type PlaceLook } from './city-render';
import {
  LiveCity,
  type Chase,
  type ChaseEnd,
  type ChatMsg,
  type LiveStatus,
  type Pumpkin,
  type PumpkinGot,
  type TruckNews,
  type Wanted,
  type WantedGot,
} from './live-city';
import { frameGate } from '@/lib/frames';

export interface Me {
  chog: number | null;
  name: string;
  color: string;
  ink: string;
  /** In jail until (ms): you walk round the jail yard until then. */
  jail: number | null;
  gang?: GangId | null;
  /** Walking as a Chog from its address alone (not proved yet): shown here, a guest to everyone else. */
  unverified?: boolean;
}

export interface Stroller {
  id: number;
  name: string;
  gang: GangId;
}

export interface Jailed extends Stroller {
  until: number;
}

/** Someone you tapped on. */
export interface Tapped {
  chog: number;
  name: string;
  gang: GangId | null;
  player: boolean;
}

export interface CityHandle {
  /** Walk to a place's door. */
  walkTo(placeId: string): void;
  emote(kind: Emote): void;
  /** Say something in the city room or your gang's. */
  say(room: 'city' | 'gang', text: string, sticker?: number): void;
  /** Put your Chog at a place's door (coming back from a heist). */
  appearAt(placeId: string): void;
  /** Out of a vault with a bag: start the getaway home. */
  run(pass: string): void;
  /** Keep walking after someone (a robber running from your vault), or stop (null). */
  chaseAfter(id: number | null): void;
  /** The practice getaway: out of the training warehouse to `home`, with practice police after you. */
  practiceChase(home: { x: number; y: number }): void;
  /** The winter cash truck (a preview, only in this browser): it drives up near you; you run the bags to `home`. */
  cashTruck(home: { x: number; y: number }): void;
  /** Jump onto the back of the truck (when you're close enough: see onTruck 'near'). */
  truckJump(): void;
  /** Picking the lock went wrong, or a corner was too much: you fall off into the snow. */
  truckThrown(): void;
  /** The lock is picked: the doors burst open and the bags fall out. */
  truckOpen(): void;
  /** How hard the truck is turning right now (-1..1), to shake the lock. */
  truckTurning(): number;
  /** Stop the truck run (closing the preview). */
  truckStop(): void;
}

/** What happened on the cash truck, for the screen to show. */
export type TruckEvent =
  | { kind: 'near' | 'far' | 'on' | 'thrown' | 'guards' | 'bumped' }
  /** The doors burst open; `by` when somebody else picked the lock (the live truck). */
  | { kind: 'open'; by?: { name: string; gang: GangId } }
  | { kind: 'bag'; bags: number; cash: number }
  | { kind: 'end'; outcome: 'home' | 'caught' | 'time' | 'gone'; bags: number; cash: number }
  /** The live truck: it rolled into town (or was already there when you came), or it's gone. */
  | { kind: 'arrived'; opened: boolean }
  | { kind: 'left'; robbed: boolean }
  /** The live truck: the server wouldn't let you on, and why. */
  | { kind: 'refused'; why: string }
  /** The live truck: somebody else carried bags home. */
  | { kind: 'haul'; name: string; gang: GangId; cash: number };

interface TruckRun {
  t: Truck;
  bags: Bag[];
  dropped: number;
  dropWait: number;
  phase: 'chase' | 'riding' | 'loot';
  near: boolean;
  carried: number;
  rand: () => number;
  home: { x: number; y: number };
  guards: Cop[] | null;
  /** When the guards got out (ms): they give you a moment before they run. */
  guardsAt: number;
  until: number;
  bumpedAt: number;
}

interface Props {
  me: Me;
  /** Used until the live server answers (and if it can't be reached). */
  strollers: Stroller[];
  jailed: Jailed[];
  places: Record<string, PlaceLook>;
  /** Chogs with a Wanted poster on them ($CHOG). */
  wanted?: number[];
  /** Halloween week (or ?halloween=1): the haunting is on, its ghosts wearing these Chogs. */
  haunt?: number[] | null;
  /** The Blood Moon is up: the city goes red. */
  moon?: boolean;
  /** Christmas: the city in snow and lights, and snow falling. */
  winter?: boolean;
  /** Someone reached a pumpkin first; `practice` for the preview's own pumpkins. */
  onPumpkin?: (e: PumpkinGot, practice?: boolean) => void;
  /** The Halloween preview: practice pumpkins round you, only in this browser. */
  practicePumpkins?: boolean;
  /** Today's Most Wanted changed, or a rival claimed the bounty. */
  onWanted?: (w: Wanted | null, got?: WantedGot) => void;
  /** You reached the Most Wanted but couldn't catch them, and why. */
  onWantedNo?: (why: string) => void;
  /** Covered by a robbery: keep moving and connected, but don't draw. */
  hidden?: boolean;
  board: Board;
  /** Keys and taps do nothing while a card or the heist is open over the city. */
  paused: boolean;
  /** At a door (or left it). `asked` is true when you tapped the building or picked it, so its card opens. */
  onDoor: (p: Place | null, asked: boolean) => void;
  /** Which part of the city you're in: a place id, 'plaza' or 'street'. */
  onArea: (area: string) => void;
  /** The big map is open. */
  mapOpen: boolean;
  onCloseMap: () => void;
  onPerson: (p: Tapped) => void;
  onLive: (status: LiveStatus, online: number) => void;
  /** The getaways running in the city changed. */
  onChase?: (chases: Chase[]) => void;
  onChaseEnd?: (e: ChaseEnd) => void;
  /** The chat: every message so far, the new one (if any) and why yours was refused (if it was). */
  onChat?: (all: ChatMsg[], fresh: ChatMsg | null, refused?: string) => void;
  /** The practice getaway ended (nothing real moves). */
  onPracticeEnd?: (outcome: 'home' | 'caught' | 'time') => void;
  /** Something happened on the cash truck. */
  onTruck?: (e: TruckEvent) => void;
  /** First visit: the gold arrow points here (the practice warehouse) until you've tried it. */
  guide?: { x: number; y: number } | null;
}

const KEYS: Record<string, [number, number]> = {
  ArrowUp: [0, -1],
  KeyW: [0, -1],
  ArrowDown: [0, 1],
  KeyS: [0, 1],
  ArrowLeft: [-1, 0],
  KeyA: [-1, 0],
  ArrowRight: [1, 0],
  KeyD: [1, 0],
};

const GUEST = { bg: '#8d89a6', fg: '#111111' };
const POLICE = { bg: '#2b59ff', fg: '#ffffff' };
const color = (gang: GangId | null) => (gang ? GANG_COLOR[gang] : GUEST);

// Where you were, kept for this tab while you look at another page (a Chog's record) and come back: the city
// picks up there instead of at the plaza. Kept 15 minutes; a spot you can't stand on is ignored.
/** The stick's area, as parts of the screen: the bottom 40% held upright, the left 40% below the top third sideways. */
const stickZone = (wide: boolean) =>
  wide ? { left: 0, top: 1 / 3, w: 0.4, h: 2 / 3 } : { left: 0, top: 0.6, w: 1, h: 0.4 };
function inStickZone(box: DOMRect, x: number, y: number) {
  const z = stickZone(box.width > box.height);
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  return fx >= z.left && fx <= z.left + z.w && fy >= z.top;
}

/** With nothing touched for this long (ms), the city draws at 30 frames a second instead of 60. */
const IDLE_MS = 10_000;

const POS_KEY = 'cw-pos';
function savedSpot(): { x: number; y: number } {
  try {
    const p = JSON.parse(sessionStorage.getItem(POS_KEY) ?? 'null') as {
      x: number;
      y: number;
      at: number;
    } | null;
    if (
      p &&
      Date.now() - p.at < 15 * 60_000 &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y) &&
      standable(p.x, p.y)
    )
      return { x: p.x, y: p.y };
  } catch {
    /* no storage */
  }
  return { ...CITY.spawn };
}
function saveSpot(x: number, y: number) {
  try {
    sessionStorage.setItem(POS_KEY, JSON.stringify({ x, y, at: Date.now() }));
  } catch {
    /* no storage */
  }
}

export const CityView = forwardRef<CityHandle, Props>(function CityView(props, ref) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bigRef = useRef<HTMLCanvasElement>(null);
  const bigWrap = useRef<HTMLDivElement>(null);
  // Opening the map on a phone (where it's wider than the screen): start scrolled to where you are.
  useEffect(() => {
    if (!props.mapOpen) return;
    requestAnimationFrame(() => {
      const w = bigWrap.current;
      const s = state.current;
      if (!w || w.scrollWidth <= w.clientWidth) return;
      w.scrollLeft = (s.x / CITY.w) * w.scrollWidth - w.clientWidth / 2;
      w.scrollTop = (s.y / CITY.h) * w.scrollHeight - w.clientHeight / 2;
    });
  }, [props.mapOpen]);
  const live = useRef(props);
  live.current = props;
  const [startAt] = useState(savedSpot);
  const state = useRef({
    x: startAt.x,
    y: startAt.y,
    face: 1 as -1 | 1,
    moving: false,
    path: [] as { x: number; y: number }[],
    target: null as { x: number; y: number } | null,
    keys: new Set<string>(),
    stick: null as { x: number; y: number } | null,
    /** When a practice Chog was last told why it can't catch the Most Wanted. */
    toldAt: 0,
    /** Getting up to speed (0..1) and the way you were last going, so starts and stops have weight. */
    ramp: 0,
    dir: { x: 0, y: 0 },
    /** Where the camera looks ahead of you, in tiles. */
    look: { x: 0, y: 0 },
    emote: null as { kind: Emote; at: number } | null,
    /** What you last said in the city room, for the bubble over your head. */
    said: null as { text: string; at: number } | null,
    door: null as Place | null,
    /** The place you asked to walk to; its card opens when you get there. */
    intent: null as string | null,
    area: '',
    walkers: new Map<number, Walker>(),
    rand: rng(Date.now() & 0xffff),
    /** Police cars circling whoever has a bag (for the show; the officers on foot make the catch). */
    patrol: [] as PatrolCar[],
    r: null as CityRenderer | null,
    net: null as LiveCity | null,
    /** The Halloween preview's practice pumpkins (only in this browser; nothing is paid). */
    pk: [] as Pumpkin[],
    pkNext: 0,
    /** Everyone drawn last frame, for taps. */
    drawn: [] as (Person & { tap?: Tapped })[],
    /** Someone you're running after (a robber with your gang's cash), and when you last steered at them. */
    after: null as number | null,
    afterAt: 0,
    /** The practice getaway, run here in the browser with the same police as a real one. */
    practice: null as { cops: Cop[]; home: { x: number; y: number }; started: number; until: number } | null,
    /** The winter cash truck, run here in the browser (a preview: nothing is paid). */
    cash: null as TruckRun | null,
    /** The live cash truck: you're right behind its back doors, and when the server put you on the back. */
    tkNear: false,
    tkOnAt: 0,
    tkBumpedAt: 0,
  });

  const jailedNow = props.me.jail !== null && props.me.jail > Date.now();

  useImperativeHandle(ref, () => ({
    walkTo(id) {
      const p = placeOf(id);
      if (!p) return;
      // Already standing at that door: there's no walk to finish, so open its card now.
      if (state.current.door?.id === p.id) return live.current.onDoor(p, true);
      goTo(p.door.x, p.door.y, p.id);
    },
    emote(kind) {
      state.current.emote = { kind, at: performance.now() };
      state.current.net?.emote(kind);
    },
    say(room, text, sticker) {
      state.current.net?.say(room, text, sticker);
    },
    appearAt(id) {
      const p = placeOf(id);
      if (!p || inJail()) return;
      const s = state.current;
      s.x = p.door.x;
      s.y = p.door.y + 0.6;
      s.path = [];
      s.target = null;
      s.r?.follow(s.x, s.y, true);
    },
    run(pass) {
      state.current.net?.run(pass);
    },
    chaseAfter(id) {
      state.current.after = id;
      state.current.afterAt = 0;
    },
    practiceChase(home) {
      const from = placeOf('training')!;
      const now = Date.now();
      state.current.practice = {
        cops: spawnCops(from, home, 0, seeded(now), -900_000),
        home,
        started: now,
        until: now + getawayTime(from.door, home),
      };
    },
    cashTruck(home) {
      const s = state.current;
      const rand = seeded(Date.now());
      const t = newTruck(previewRoute({ x: s.x, y: s.y }, rand));
      s.cash = {
        t,
        bags: [],
        dropped: 0,
        dropWait: 0,
        phase: 'chase',
        near: false,
        carried: 0,
        rand,
        home,
        guards: null,
        guardsAt: 0,
        until: 0,
        bumpedAt: 0,
      };
      if (s.r) {
        s.r.truck.reset();
        s.r.truck.truck = t;
        s.r.truck.bags = s.cash.bags;
        s.r.truck.snow = true;
      }
    },
    truckJump() {
      const c = state.current.cash;
      // The live truck: ask the server (it says 'on' when you're on).
      if (!c) {
        if (state.current.tkNear) state.current.net?.truckSend('tk-on');
        return;
      }
      if (c.phase !== 'chase' || !c.near) return;
      c.phase = 'riding';
      c.near = false;
      if (state.current.r) state.current.r.truck.riding = true;
      live.current.onTruck?.({ kind: 'on' });
    },
    truckThrown() {
      const s = state.current;
      const c = s.cash;
      if (!c) {
        // The live truck: the server puts you down beside it.
        s.net?.truckSend('tk-off');
        s.ramp = 0;
        live.current.onTruck?.({ kind: 'thrown' });
        return;
      }
      if (c.phase !== 'riding') return;
      c.phase = 'chase';
      if (s.r) s.r.truck.riding = false;
      // Off the back and into the snow, a step to the side of the lane.
      const p = poseAt(c.t.route, c.t.s);
      const back = rearOf(p);
      const off = slide(back.x, back.y, -p.hx * 1.2 + -p.hy * 0.8, -p.hy * 1.2 + p.hx * 0.8);
      s.x = off.x;
      s.y = off.y;
      s.ramp = 0;
      live.current.onTruck?.({ kind: 'thrown' });
    },
    truckOpen() {
      const s = state.current;
      const c = s.cash;
      if (!c) {
        // The live truck: tell the server (no sooner than it believes anyone could pick three pins).
        const wait = Math.max(0, s.tkOnAt + LOCK_MIN_MS + 150 - performance.now());
        setTimeout(() => state.current.net?.truckSend('tk-open'), wait);
        return;
      }
      if (c.phase !== 'riding') return;
      c.phase = 'loot';
      slam(c.t);
      if (s.r) {
        s.r.truck.riding = false;
        s.r.truck.openAt = performance.now();
      }
      const p = poseAt(c.t.route, c.t.s);
      const back = rearOf(p);
      const off = slide(back.x, back.y, -p.hx * 0.9, -p.hy * 0.9);
      s.x = off.x;
      s.y = off.y;
      live.current.onTruck?.({ kind: 'open' });
    },
    truckTurning() {
      return state.current.cash?.t.turning ?? state.current.net?.truck?.t.turning ?? 0;
    },
    truckStop() {
      const s = state.current;
      s.cash = null;
      s.r?.truck.reset();
      if (s.r) s.r.truck.snow = false;
    },
  }));

  function inJail() {
    const j = live.current.me.jail;
    return j !== null && j > Date.now();
  }

  function goTo(x: number, y: number, intent: string | null = null) {
    const s = state.current;
    s.intent = intent;
    if (inJail()) {
      // In the jail yard you can only shuffle about inside the fence.
      if (inPen(x, y)) {
        s.path = [{ x, y }];
        s.target = { x, y };
      }
      return;
    }
    const r = route(s.x, s.y, x, y);
    if (!r) return;
    s.path = smooth(s, r);
    // End exactly on the spot asked for when it's free (doors sit between two tiles).
    if (standable(x, y)) s.path.push({ x, y });
    s.target = { x, y };
  }

  // Jailed: you start in the jail yard. Let out: you walk out of the gate.
  useEffect(() => {
    const s = state.current;
    const jail = placeOf('jail')!;
    if (jailedNow) {
      s.x = jail.x + 2 + Math.random() * 6;
      s.y = jail.y + jail.h + 1.5;
    } else if (inPen(s.x, s.y)) {
      s.x = jail.door.x;
      s.y = jail.door.y;
    }
    s.path = [];
    s.target = null;
    s.r?.follow(s.x, s.y, true);
  }, [jailedNow]);

  // The live connection: a new one whenever you switch Chog or go in or out of jail (the ticket changes).
  useEffect(() => {
    const s = state.current;
    const net = new LiveCity(props.me.unverified ? null : props.me.chog, () => ({ x: s.x, y: s.y }), {
      fix: (x, y) => {
        s.x = x;
        s.y = y;
        s.path = [];
        s.target = null;
      },
      status: (st, online) => live.current.onLive(st, online),
      chase: () => live.current.onChase?.([...net.chases.values()]),
      chaseEnd: (e) => {
        if (s.after === e.id) s.after = null;
        live.current.onChaseEnd?.(e);
      },
      chat: (fresh, refused) => live.current.onChat?.(net.chat, fresh, refused),
      said: (text) => {
        s.said = { text, at: performance.now() };
      },
      pumpkin: (e) => {
        s.r?.hunts.grabbed(e, performance.now());
        live.current.onPumpkin?.(e);
      },
      wanted: (w, got) => live.current.onWanted?.(w, got),
      wantedNo: (why) => live.current.onWantedNo?.(why),
      truck: (e) => truckNews(e),
    });
    s.net = net;
    /** The live cash truck's news, for the screen (yours) and the renderer (everyone's). */
    function truckNews(e: TruckNews) {
      const ev = live.current.onTruck;
      const mine = (id: number) => id === net.you;
      const r = s.r;
      if (e.kind === 'new') {
        if (r) r.truck.openAt = net.truck?.opened ? performance.now() - 5000 : 0;
        ev?.({ kind: 'arrived', opened: !!net.truck?.opened });
      } else if (e.kind === 'on' && mine(e.id)) {
        s.tkOnAt = performance.now();
        s.tkNear = false;
        s.path = [];
        s.target = null;
        ev?.({ kind: 'on' });
      } else if (e.kind === 'open') {
        if (r) r.truck.openAt = performance.now();
        ev?.(mine(e.id) ? { kind: 'open' } : { kind: 'open', by: { name: e.name, gang: e.gang } });
      } else if (e.kind === 'bag') {
        if (r && Number.isFinite(e.x)) r.truck.grabbed(e, `+$${BAGS.cash}`, performance.now());
        if (mine(e.id) || e.chog === live.current.me.chog)
          ev?.({ kind: 'bag', bags: e.n, cash: e.n * BAGS.cash });
      } else if (e.kind === 'guards') ev?.({ kind: 'guards' });
      else if (e.kind === 'end') {
        if (mine(e.id) || e.chog === live.current.me.chog)
          ev?.({ kind: 'end', outcome: e.outcome, bags: e.bags, cash: e.cash });
        else if (e.outcome === 'home') ev?.({ kind: 'haul', name: e.name, gang: e.gang, cash: e.cash });
      } else if (e.kind === 'gone') {
        s.tkNear = false;
        r?.truck.reset();
        ev?.({ kind: 'left', robbed: e.robbed });
      } else if (e.kind === 'no') ev?.({ kind: 'refused', why: e.why });
    }
    const t = setInterval(() => live.current.onLive(net.status, net.online), 2000);
    return () => {
      clearInterval(t);
      net.stop();
      if (s.net === net) s.net = null;
    };
  }, [props.me.chog, props.me.unverified, jailedNow]);

  useEffect(() => {
    const cv = canvasRef.current!;
    const s = state.current;
    const r = new CityRenderer(cv, () => {});
    s.r = r;
    const body = getComputedStyle(document.body);
    r.font = body.getPropertyValue('--font-display').trim() || 'Impact, sans-serif';
    // Your footsteps and turns, quiet. The vault's sound button mutes these too.
    const steps = new Sound();
    const muted = () => {
      try {
        return localStorage.getItem('heist-muted') === '1';
      } catch {
        return false;
      }
    };
    r.onStep = (what, style) => {
      if (live.current.hidden || live.current.paused || muted()) return;
      if (what === 'step') steps.step(style);
      else steps.flick();
    };
    r.bodyFont = body.getPropertyValue('--font-sans').trim() || 'Arial, sans-serif';
    const fit = () => {
      const b = cv.parentElement!.getBoundingClientRect();
      r.resize(b.width, b.height);
      r.follow(s.x, s.y, true);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(cv.parentElement!);
    void document.fonts?.ready.then(fit);

    const onKey = (e: KeyboardEvent, down: boolean) => {
      if (!KEYS[e.code]) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return;
      if (down && live.current.paused) return;
      e.preventDefault();
      if (down) {
        s.keys.add(e.code);
        s.path = [];
        s.target = null;
        s.intent = null;
      } else s.keys.delete(e.code);
    };
    const kd = (e: KeyboardEvent) => onKey(e, true);
    const ku = (e: KeyboardEvent) => onKey(e, false);
    const blur = () => s.keys.clear();
    window.addEventListener('keydown', kd);
    window.addEventListener('keyup', ku);
    window.addEventListener('blur', blur);
    // Any touch, click or key: back to full speed at once (see the idle rule in step()).
    let activeAt = performance.now();
    const active = () => (activeAt = performance.now());
    const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const;
    for (const ev of ACTIVITY) window.addEventListener(ev, active, { passive: true });

    let raf = 0;
    let last = performance.now();
    let miniAt = 0;
    let savedAt = 0;
    const gate = frameGate();
    let idleSkip = false;
    // One bad frame must never stop the game: if drawing throws, the next frame still comes.
    const frame = (now: number) => {
      try {
        step(now);
      } catch (e) {
        console.error(e);
        raf = requestAnimationFrame(frame);
      }
    };
    const step = (now: number) => {
      if (!gate(now)) {
        raf = requestAnimationFrame(frame);
        return;
      }
      // Idle: nothing touched for 10 seconds, your Chog standing still and no chase on (or, on a computer, the
      // game's window isn't the one in front): draw every other frame, 30 a second instead of 60, the rate Unity
      // runs phone games at by default to save battery and heat, and what iPhones drop web pages to in Low Power
      // Mode. Your first touch brings it straight back to 60. Everything moves by the time passed, so no speed
      // changes, only smoothness while you watch.
      const busy =
        s.keys.size > 0 ||
        !!s.stick ||
        s.path.length > 0 ||
        s.moving ||
        !!s.practice ||
        !!s.cash ||
        !!s.after ||
        (s.net?.chases.size ?? 0) > 0 ||
        r.turning;
      if (busy) activeAt = now;
      if (now - activeAt > IDLE_MS || !document.hasFocus()) {
        idleSkip = !idleSkip;
        if (idleSkip) {
          raf = requestAnimationFrame(frame);
          return;
        }
      }
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const p = live.current;
      const jailed = p.me.jail !== null && p.me.jail > Date.now();

      // Your Chog. Carrying the truck's cash bags slows you down, and on the back of the truck you go where it goes.
      const cp = s.cash;
      // The live cash truck (the preview, when it's running, takes its place on this screen).
      const lt = cp ? null : (s.net?.truck ?? null);
      const you = s.net?.you ?? null;
      const myBags = lt && you !== null ? (lt.carriers.get(you) ?? 0) : 0;
      const heavy = carrySpeed(cp ? cp.carried : myBags);
      const riding = cp?.phase === 'riding' || (!!lt && you !== null && lt.riders.has(you));
      if (riding) {
        s.path = [];
        s.target = null;
      }
      let vx = 0;
      let vy = 0;
      if (!p.paused && !riding) {
        for (const k of s.keys) {
          vx += KEYS[k]![0];
          vy += KEYS[k]![1];
        }
        if (s.stick) {
          vx = s.stick.x;
          vy = s.stick.y;
        }
      }
      if (vx || vy) {
        const len = Math.hypot(vx, vy);
        // Up to full speed in about a tenth of a second: quick, but you feel the push.
        s.ramp = Math.min(1, s.ramp + dt / 0.12);
        s.dir = { x: vx / len, y: vy / len };
        const sp = (WALK_SPEED * heavy * (0.5 + 0.5 * s.ramp) * dt * Math.min(1, len)) / len;
        const n = (jailed ? slideInPen : slide)(s.x, s.y, vx * sp, vy * sp);
        s.moving = n.x !== s.x || n.y !== s.y;
        s.x = n.x;
        s.y = n.y;
        if (Math.abs(vx) > 0.1) s.face = vx < 0 ? -1 : 1;
      } else if (s.ramp > 0 && !s.path.length) {
        // Let go: a short glide to a stop instead of freezing on the spot.
        s.ramp = Math.max(0, s.ramp - dt / 0.09);
        const sp = WALK_SPEED * heavy * 0.55 * s.ramp * dt;
        const n = (jailed ? slideInPen : slide)(s.x, s.y, s.dir.x * sp, s.dir.y * sp);
        s.moving = s.ramp > 0.3 && (n.x !== s.x || n.y !== s.y);
        s.x = n.x;
        s.y = n.y;
      } else if (s.path.length && !p.paused) {
        let left = WALK_SPEED * heavy * dt;
        while (left > 0 && s.path.length) {
          const to = s.path[0]!;
          const dx = to.x - s.x;
          const dy = to.y - s.y;
          const d = Math.hypot(dx, dy);
          if (Math.abs(dx) > 0.05) s.face = dx < 0 ? -1 : 1;
          if (d <= left) {
            s.x = to.x;
            s.y = to.y;
            s.path.shift();
            left -= d;
          } else {
            s.x += (dx / d) * left;
            s.y += (dy / d) * left;
            left = 0;
          }
        }
        s.moving = true;
        if (!s.path.length) s.target = null;
      } else s.moving = false;

      // The cash truck: it drives on; you catch it, ride it, then grab the bags and run them home.
      const truckCops: Person[] = [];
      let truckGoal: { x: number; y: number } | null = null;
      if (cp) {
        const ev = live.current.onTruck;
        stepTruck(cp.t, dt);
        const pose = poseAt(cp.t.route, cp.t.s);
        const back = rearOf(pose);
        const finish = (outcome: 'home' | 'caught' | 'time' | 'gone') => {
          s.cash = null;
          r.truck.reset();
          r.truck.snow = false;
          ev?.({ kind: 'end', outcome, bags: cp.carried, cash: cp.carried * BAGS.cash });
        };
        if (cp.phase === 'riding') {
          s.x = back.x;
          s.y = back.y;
          s.moving = false;
          s.face = pose.hx < -0.2 ? -1 : pose.hx > 0.2 ? 1 : s.face;
          if (cp.t.state === 'gone') finish('gone');
        } else if (cp.phase === 'chase') {
          truckGoal = back;
          const near = Math.hypot(s.x - back.x, s.y - back.y) < TRUCK.grab && cp.t.state !== 'gone';
          if (near !== cp.near) {
            cp.near = near;
            ev?.({ kind: near ? 'near' : 'far' });
          }
          // Standing in its way: it shoves you aside (it never stops for you).
          const fx = s.x - pose.x;
          const fy = s.y - pose.y;
          const along = fx * pose.hx + fy * pose.hy;
          const across = -fx * pose.hy + fy * pose.hx;
          if (
            Math.abs(along) < TRUCK.length / 2 + 0.1 &&
            Math.abs(across) < TRUCK.width / 2 + 0.25 &&
            along > -TRUCK.length / 2 + 0.2
          ) {
            const push = across >= 0 ? 1 : -1;
            const n = slide(
              s.x,
              s.y,
              -pose.hy * push * 0.9 + pose.hx * 0.4,
              pose.hx * push * 0.9 + pose.hy * 0.4,
            );
            s.x = n.x;
            s.y = n.y;
            s.ramp = 0;
            if (now - cp.bumpedAt > 1500) {
              cp.bumpedAt = now;
              ev?.({ kind: 'bumped' });
            }
          }
          if (cp.t.state === 'gone') finish('gone');
        } else {
          // The doors are open: bags tumble out while it brakes (and a few more once it's stopped).
          cp.dropWait -= dt;
          if (cp.dropped < BAGS.count && cp.dropWait <= 0) {
            cp.bags.push(dropBag(cp.t, cp.dropped++, cp.rand));
            cp.dropWait = BAGS.every;
          }
          stepBags(cp.bags, dt);
          for (const b of [...cp.bags])
            if (b.age > 0.35 && Math.hypot(b.x - s.x, b.y - s.y) < BAGS.grab) {
              cp.bags.splice(cp.bags.indexOf(b), 1);
              cp.carried++;
              r.truck.grabbed(b, `+$${BAGS.cash}`, now);
              ev?.({ kind: 'bag', bags: cp.carried, cash: cp.carried * BAGS.cash });
            }
          // Stopped: the guards jump out of the cab, give you a moment, then come for you.
          if (cp.t.state === 'stopped' && !cp.guards) {
            const fake = {
              id: 'truck',
              kind: 'plaza',
              x: pose.x,
              y: pose.y,
              w: 1,
              h: 1,
              // The cab's door, on the driver's side (the left), so they climb out beside the truck.
              door: {
                x: pose.x + pose.hx * 0.7 + pose.hy * (TRUCK.width / 2 + 0.55),
                y: pose.y + pose.hy * 0.7 - pose.hx * (TRUCK.width / 2 + 0.55),
              },
            } as Place;
            cp.guards = spawnCops(fake, cp.home, 1, cp.rand, -800_000);
            cp.guardsAt = Date.now();
            cp.until = Date.now() + getawayTime({ x: s.x, y: s.y }, cp.home) + 8000;
            ev?.({ kind: 'guards' });
          }
          if (cp.guards) {
            const t = Date.now();
            if (cp.carried > 0 && Math.hypot(s.x - cp.home.x, s.y - cp.home.y) < 1.4) finish('home');
            else if (t > cp.until) finish('time');
            // The same head start as a getaway from a vault (HEAD_START, 3 s) before they run.
            else if (t - cp.guardsAt > HEAD_START * 1000 && !p.paused && stepCops(cp.guards, s, cp.home, dt))
              finish('caught');
            for (const k of cp.guards)
              truckCops.push({
                key: `guard${k.id}`,
                chog: k.chog,
                name: 'Guard',
                color: POLICE.bg,
                ink: POLICE.fg,
                x: k.x,
                y: k.y,
                face: k.face,
                moving: k.moving,
                cop: true,
              } as Person);
          }
          if (cp.carried > 0) truckGoal = cp.home;
        }
      }
      // The live cash truck: the server drives it; here it runs on smoothly, carries you while you ride, and the
      // gold arrow points at it, then at the nearest bag, then home.
      let ltBack: { x: number; y: number } | null = null;
      if (lt && s.net) {
        s.net.runTruck(now, dt);
        const pose = poseAt(lt.t.route, lt.t.s);
        const back = rearOf(pose);
        ltBack = back;
        const ev = live.current.onTruck;
        const canRob = p.me.chog !== null && !p.me.unverified && !!p.me.gang && !jailed;
        if (riding) {
          s.x = back.x;
          s.y = back.y;
          s.moving = false;
          s.face = pose.hx < -0.2 ? -1 : pose.hx > 0.2 ? 1 : s.face;
        }
        const chasing = canRob && !riding && !lt.opened && lt.t.state === 'driving';
        const near = chasing && Math.hypot(s.x - back.x, s.y - back.y) < TRUCK.grab;
        if (near !== s.tkNear) {
          s.tkNear = near;
          ev?.({ kind: near ? 'near' : 'far' });
        }
        if (chasing) {
          truckGoal = back;
          // Standing in its way: it shoves you aside (it never stops for you).
          const fx = s.x - pose.x;
          const fy = s.y - pose.y;
          const along = fx * pose.hx + fy * pose.hy;
          const across = -fx * pose.hy + fy * pose.hx;
          if (
            Math.abs(along) < TRUCK.length / 2 + 0.1 &&
            Math.abs(across) < TRUCK.width / 2 + 0.25 &&
            along > -TRUCK.length / 2 + 0.2
          ) {
            const push = across >= 0 ? 1 : -1;
            const n = slide(
              s.x,
              s.y,
              -pose.hy * push * 0.9 + pose.hx * 0.4,
              pose.hx * push * 0.9 + pose.hy * 0.4,
            );
            s.x = n.x;
            s.y = n.y;
            s.ramp = 0;
            if (now - s.tkBumpedAt > 1500) {
              s.tkBumpedAt = now;
              ev?.({ kind: 'bumped' });
            }
          }
        }
        if (myBags > 0) truckGoal = (p.me.gang && placeOf(p.me.gang)?.door) || null;
        else if (canRob && lt.opened && lt.bags.length) {
          let best = lt.bags[0]!;
          for (const b of lt.bags)
            if (Math.hypot(b.x - s.x, b.y - s.y) < Math.hypot(best.x - s.x, best.y - s.y)) best = b;
          truckGoal = { x: best.x, y: best.y };
        }
      }

      const door = jailed || riding ? null : (doorAt(s.x, s.y) ?? null);
      if (door !== s.door) {
        s.door = door;
        p.onDoor(door, !!door && s.intent === door.id);
        // Passing someone else's door on the way doesn't count: only arriving at the one you asked for.
        if (door && s.intent === door.id) s.intent = null;
      }
      const area = areaAt(s.x, s.y);
      if (area !== s.area) {
        s.area = area;
        p.onArea(area);
      }

      const net = s.net;
      net?.move(s.x, s.y, s.face, s.moving, now);
      // A stroller who's in jail stands in the jail yard instead.
      const locked = new Set(p.jailed.filter((j) => j.until > Date.now()).map((j) => j.id));
      const people: (Person & { tap?: Tapped })[] = [];
      const bags = new Map<number, number>();
      let mine: Chase | undefined;
      if (net)
        for (const c of net.chases.values()) {
          bags.set(c.id, c.bag);
          if (c.chog === p.me.chog) mine = c;
        }
      if (net && net.status === 'live') {
        // Everyone else, from the live server.
        for (const o of net.people.values()) {
          if (o.id === net.you || Number.isNaN(o.nx) || now - o.seen > 3000) continue;
          if (o.npc && o.chog !== null && locked.has(o.chog)) continue;
          const at =
            ltBack && lt?.riders.has(o.id)
              ? { x: ltBack.x, y: ltBack.y, face: o.face, moving: false }
              : net.at(o, now);
          const c = o.cop ? POLICE : color(o.gang);
          const tkBags = lt?.carriers.get(o.id);
          people.push({
            key: `p${o.id}`,
            chog: o.chog,
            name: o.name,
            color: c.bg,
            ink: c.fg,
            x: at.x,
            y: at.y,
            face: at.face,
            moving: at.moving,
            npc: o.npc && !o.cop,
            cop: o.cop,
            gang: o.gang,
            bag: bags.get(o.id) ?? (tkBags ? tkBags * BAGS.cash : undefined),
            emote: o.emote,
            said: o.said,
            tap:
              o.chog !== null && !o.cop
                ? { chog: o.chog, name: o.name, gang: o.gang, player: !o.npc }
                : undefined,
          });
        }
        // Running after a robber: steer at them a few times a second.
        if (s.after !== null && now - s.afterAt > 300) {
          s.afterAt = now;
          const o = net.people.get(s.after);
          if (o && !Number.isNaN(o.nx)) {
            const at = net.at(o, now);
            goTo(at.x, at.y);
          } else s.after = null;
        }
      } else {
        // Offline: today's strollers, walked here.
        for (const c of p.strollers) {
          if (locked.has(c.id)) continue;
          let w = s.walkers.get(c.id);
          if (!w) {
            w = newWalker(s.rand);
            s.walkers.set(c.id, w);
          }
          stepWalker(w, dt, s.rand);
          people.push({
            key: `npc${c.id}`,
            chog: c.id,
            name: c.name,
            color: color(c.gang).bg,
            ink: color(c.gang).fg,
            x: w.x,
            y: w.y,
            face: w.face,
            moving: w.moving,
            npc: true,
            gang: c.gang,
            tap: { chog: c.id, name: c.name, gang: c.gang, player: false },
          });
        }
      }
      // Jailed Chogs nobody is playing stand in the yard.
      const here = new Set(people.map((x) => x.chog));
      if (p.me.chog !== null) here.add(p.me.chog);
      const yard = jailedPeople(
        p.jailed.filter((j) => !here.has(j.id)),
        now,
      );
      people.push(...yard);
      people.push({
        key: 'me',
        chog: p.me.chog,
        name: p.me.name,
        color: p.me.color,
        ink: p.me.ink,
        x: s.x,
        y: s.y,
        face: s.face,
        moving: s.moving,
        me: true,
        gang: p.me.gang,
        bag:
          mine?.bag ??
          (s.cash?.carried ? s.cash.carried * BAGS.cash : myBags ? myBags * BAGS.cash : undefined),
        emote: s.emote ?? undefined,
        said: s.said ?? undefined,
      });
      if (p.wanted?.length) {
        const wanted = new Set(p.wanted);
        for (const x of people) if (x.chog !== null && !x.cop && wanted.has(x.chog)) x.wanted = true;
      }
      // The live hunts: pumpkins on the street, and today's Most Wanted with the bounty on their head.
      // The Halloween preview: three practice pumpkins somewhere near you, a new one a moment after you take one.
      if (p.practicePumpkins) {
        const at = Date.now();
        s.pk = s.pk.filter((k) => k.until > at);
        // They hop away from you, like the real ones.
        for (const k of s.pk) {
          const to = hopAway(k, [{ x: s.x, y: s.y }], at, Math.random);
          if (!to) continue;
          k.hop = { fx: k.x, fy: k.y, at: now };
          k.x = to.x;
          k.y = to.y;
        }
        for (const k of s.pk)
          if (Math.hypot(k.x - s.x, k.y - s.y) < PUMPKIN_GRAB) {
            s.pk = s.pk.filter((x) => x !== k);
            s.pkNext = at + 1500;
            const got = {
              ...k,
              chog: p.me.chog ?? 0,
              name: p.me.name,
              gang: (p.me.gang ?? 'mcga') as GangId,
            };
            r.hunts.grabbed(got, now);
            live.current.onPumpkin?.(got, true);
          }
        if (s.pk.length < 3 && at >= s.pkNext) {
          const near = pumpkinSpots().filter((q) => {
            const d = Math.hypot(q.x - s.x, q.y - s.y);
            return d > 4 && d < 12 && s.pk.every((k) => Math.hypot(k.x - q.x, k.y - q.y) > 5);
          });
          const q = near[Math.floor(Math.random() * near.length)];
          if (q) {
            const gold = Math.random() < 0.15;
            s.pk.push({
              id: `practice${at.toString(36)}`,
              x: q.x,
              y: q.y,
              gold,
              cash: gold ? 1500 : 300 + Math.floor(Math.random() * 5) * 50,
              until: at + 120_000,
            });
          }
          s.pkNext = at + 400;
        }
      } else s.pk = [];
      // Local testing only: the city's state, to walk somewhere and look.
      if (location.hostname === 'localhost')
        Object.assign(window, { __city: s, __game: { route, poseAt, rearOf, placeOf } });
      r.hunts.pumpkins = s.pk.length ? [...(s.net?.pumpkins ?? []), ...s.pk] : (s.net?.pumpkins ?? []);
      r.hunts.moon = !!p.moon;
      // Christmas: snow on everything and lights on the rooflines; snow falls then, and whenever the truck is out.
      r.setChristmas(!!p.winter);
      r.truck.snow = !!p.winter || !!s.cash || !!lt;
      if (lt) {
        r.truck.truck = lt.t;
        r.truck.bags = lt.bags;
        r.truck.riding = lt.riders.size > 0;
      } else if (!cp && r.truck.truck) r.truck.reset();
      const most = s.net?.wanted;
      if (most && !most.claimed)
        for (const x of people)
          if (x.chog === most.chog && !x.cop && !x.npc) {
            x.hunted = most.bounty;
            x.huntedSafe = s.net?.wantedSafe ?? null;
            // A practice (unverified) Chog isn't a hunter on the live server: tell it here why nothing happens.
            if (p.me.unverified && Math.hypot(x.x - s.x, x.y - s.y) < 0.8 && Date.now() - s.toldAt > 6000) {
              s.toldAt = Date.now();
              p.onWantedNo?.('verify');
            }
          }
      // The practice getaway: step its police, and end it at the goal, on a catch or when time's up.
      const pr = s.practice;
      if (pr) {
        const t = Date.now();
        let end: 'home' | 'caught' | 'time' | null = null;
        if (Math.hypot(s.x - pr.home.x, s.y - pr.home.y) < 1.4) end = 'home';
        else if (t > pr.until) end = 'time';
        else if (t - pr.started > HEAD_START * 1000 && !p.paused && stepCops(pr.cops, s, pr.home, dt))
          end = 'caught';
        for (const k of pr.cops)
          people.push({
            key: `cop${k.id}`,
            chog: k.chog,
            name: 'Police',
            color: POLICE.bg,
            ink: POLICE.fg,
            x: k.x,
            y: k.y,
            face: k.face,
            moving: k.moving,
            cop: true,
          });
        if (end) {
          s.practice = null;
          p.onPracticeEnd?.(end);
        }
      }
      people.push(...truckCops);
      s.drawn = people;
      // Two police cars come round each bag (four at most) and drive off when it's over.
      const bagged = people.filter((q) => q.bag || (q.me && (pr || s.cash?.guards)));
      const want = Math.min(4, bagged.length * 2);
      while (s.patrol.length > want) s.patrol.pop();
      while (s.patrol.length < want) s.patrol.push(spawnPatrol(bagged[s.patrol.length >> 1]!, s.rand));
      s.patrol.forEach((car, i) => stepPatrol([car], bagged[i >> 1]!, dt, s.rand));
      r.sirens = s.patrol;
      // Sirens: as loud as the nearest police car is close; on your own run they never quite go away.
      if (s.patrol.length && !p.hidden && !muted()) {
        const near = Math.min(...s.patrol.map((c) => Math.hypot(c.x - s.x, c.y - s.y)));
        const mineNow = !!mine?.bag || !!pr;
        steps.policeLevel(Math.max(mineNow ? 0.15 : 0, 1 - near / 14));
      } else steps.policeOff();
      const home = mine
        ? placeOf(mine.home)?.door
        : pr
          ? pr.home
          : (truckGoal ?? (s.cash ? undefined : (p.guide ?? undefined)));

      r.places = p.places;
      r.board = p.board;
      // The camera leads you a little in the way you're going, so you see what's coming.
      const lead = s.moving ? 1.6 : 0;
      const ldx = s.path.length ? s.path[0]!.x - s.x : s.dir.x;
      const ldy = s.path.length ? s.path[0]!.y - s.y : s.dir.y;
      const ll = Math.hypot(ldx, ldy) || 1;
      s.look.x += ((ldx / ll) * lead - s.look.x) * Math.min(1, dt * 2.5);
      s.look.y += ((ldy / ll) * lead - s.look.y) * Math.min(1, dt * 2.5);
      r.follow(s.x + s.look.x, s.y + s.look.y);
      if (!p.hidden)
        r.draw(people, now, {
          jailed: [],
          target: s.target,
          door,
          goal: home ? { x: home.x, y: home.y, from: { x: s.x, y: s.y } } : null,
        });

      if (!p.hidden && now - miniAt > 120) {
        miniAt = now;
        if (now - savedAt > 1000) {
          savedAt = now;
          saveSpot(s.x, s.y);
        }
        lastAt.x = s.x;
        lastAt.y = s.y;
        lastAt.people = people;
        const layer = drawMap(s.x, s.y, people, p.places, now, home);
        drawLocal(miniCanvas(), layer, s.x, s.y);
        if (p.mapOpen) {
          drawBig(bigRef.current, p.places, r.font, now);
          if (phoneMap.cv) drawBig(phoneMap.cv, p.places, r.font, now, phoneMap.view);
        }
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
      window.removeEventListener('blur', blur);
      for (const ev of ACTIVITY) window.removeEventListener(ev, active);
      steps.policeOff();
    };
  }, []);

  // Halloween: the haunting goes on (and comes off) with the event, or during judging with the Blood Moon. It
  // fades in and out (the renderer drops it once it's faded out).
  const hauntKey = props.haunt?.join(',') ?? '';
  useEffect(() => {
    const r = state.current.r;
    if (!r) return;
    if (props.haunt?.length) {
      // Made again only when the ghosts change (hauntKey), not on every render. (How far it has faded in is the
      // renderer's, so a new set of ghosts carries on from there.)
      r.haunt = new Halloween(props.haunt);
      r.hauntOn = true;
    } else r.hauntOn = false;
  }, [hauntKey]);

  // Pointer: a tap walks you there (or to a building's door); press and drag steers like a joystick.
  // On a touch screen the stick shows: a ring where your thumb landed and a knob under it. The ring stays where
  // your thumb landed until you lift it, the way Roblox's phone stick does: a ring that followed the thumb crept
  // across the screen over a long walk (to the edge, where the thumb slid off and you stopped, or up the middle
  // under your hand). Full speed comes a short push out, so the thumb hardly travels.
  // A thumb starts the stick only low on the screen, where Roblox puts it (the bottom 40% of a phone held upright;
  // held sideways, the left 40% below the top third), so your hand stays off the city. Taps work anywhere, and a
  // mouse drags from anywhere.
  const press = useRef<{
    x: number;
    y: number;
    id: number;
    dragged: boolean;
    touch: boolean;
    /** Started in the stick's area (always, for a mouse). */
    steer: boolean;
  } | null>(null);
  const [zoneHint, setZoneHint] = useState(0);
  useEffect(() => {
    if (!zoneHint) return;
    const t = setTimeout(() => setZoneHint(0), 1400);
    return () => clearTimeout(t);
  }, [zoneHint]);
  const [joy, setJoy] = useState<{ bx: number; by: number; kx: number; ky: number } | null>(null);
  const [walked, setWalked] = useState(true);
  useEffect(() => {
    try {
      setWalked(localStorage.getItem('chog-world:walked') === '1');
    } catch {
      /* no storage */
    }
  }, []);
  /** Full speed this far from where the thumb landed (px); the knob stops here too. */
  const RIM = 32;
  /** A thumb resting this close to where it landed doesn't move you. */
  const DEAD = 6;
  // A phone gets its own full-screen map.
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const q = matchMedia('(max-width: 639px)');
    const on = () => setPhone(q.matches);
    on();
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  function onDown(e: React.PointerEvent) {
    if (live.current.paused) return;
    // One finger walks; another landing on the street (or lifting off a button that just closed) leaves it be.
    if (press.current && press.current.id !== e.pointerId) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const touch = e.pointerType === 'touch';
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    press.current = {
      x: e.clientX,
      y: e.clientY,
      id: e.pointerId,
      dragged: false,
      touch,
      steer: !touch || inStickZone(box, e.clientX, e.clientY),
    };
  }
  function onMove(e: React.PointerEvent) {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    const d = Math.hypot(dx, dy);
    if (!p.steer) {
      // A drag higher up: not a tap, and nothing moves; the stick's area lights up once to show where it is.
      if (d > 12 && !p.dragged) {
        p.dragged = true;
        setZoneHint(Date.now());
      }
      return;
    }
    if (d > 12 || p.dragged) {
      if (!p.dragged && !walked) {
        setWalked(true);
        try {
          localStorage.setItem('chog-world:walked', '1');
        } catch {
          /* no storage */
        }
      }
      p.dragged = true;
      state.current.path = [];
      state.current.target = null;
      // Speed rises from nothing at the dead zone to full at the rim; past the rim it stays full, any distance.
      const speed = Math.min(1, (d - DEAD) / (RIM - DEAD));
      state.current.stick = d > DEAD ? { x: (dx / d) * speed, y: (dy / d) * speed } : null;
      if (p.touch) {
        const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const k = Math.min(1, RIM / Math.max(d, 1e-6));
        setJoy({ bx: p.x - box.left, by: p.y - box.top, kx: dx * k, ky: dy * k });
      }
    }
  }
  function onUp(e: React.PointerEvent) {
    // Only the walking finger's lift stops you: a phone sends another finger's lift here when the button it was
    // on goes away (picking an emoji closes the panel under that finger).
    if (press.current && press.current.id !== e.pointerId) return;
    const p = press.current;
    press.current = null;
    state.current.stick = null;
    setJoy(null);
    if (!p || p.dragged || live.current.paused) return;
    const r = state.current.r;
    if (!r) return;
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const w = r.toWorld(e.clientX - box.left, e.clientY - box.top);
    // A Chog under your finger (their head sits above their feet). Nearest first.
    const hit = state.current.drawn
      .filter((c) => c.tap && Math.abs(c.x - w.x) < 0.5 && w.y > c.y - 1.5 && w.y < c.y + 0.3)
      .sort((a, b) => Math.abs(a.x - w.x) - Math.abs(b.x - w.x))[0];
    if (hit?.tap) return live.current.onPerson(hit.tap);
    if (inJail()) return goTo(w.x, w.y);
    const place = CITY.places.find(
      (pl) => w.x >= pl.x && w.x < pl.x + pl.w && w.y >= pl.y - 0.7 && w.y < pl.y + pl.h,
    );
    if (place) return goTo(place.door.x, place.door.y, place.id);
    if (groundAt(Math.floor(w.x), Math.floor(w.y)) === Ground.Pen)
      return goTo(placeOf('jail')!.door.x, placeOf('jail')!.door.y, 'jail');
    goTo(w.x, w.y);
  }

  /** A tap on the big map walks you there (to the door, for a building). */
  function onMap(e: React.MouseEvent<HTMLCanvasElement>) {
    if (inJail()) return;
    const box = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * CITY.w;
    const y = ((e.clientY - box.top) / box.height) * CITY.h;
    const place = CITY.places.find(
      (pl) => x >= pl.x - 1 && x < pl.x + pl.w + 1 && y >= pl.y - 1 && y < pl.y + pl.h + 3,
    );
    if (place) goTo(place.door.x, place.door.y, place.id);
    else goTo(x, y);
    live.current.onCloseMap();
  }

  return (
    <div className="absolute inset-0 touch-none select-none overflow-hidden">
      <canvas
        ref={canvasRef}
        className="absolute inset-0"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      />
      {joy && (
        <div className="pointer-events-none absolute z-10" style={{ left: joy.bx, top: joy.by }}>
          <div className="absolute -left-[56px] -top-[56px] h-[112px] w-[112px] rounded-full bg-white/[0.07] shadow-[inset_0_0_0_1.5px_rgba(255,255,255,0.22),0_10px_30px_rgba(0,0,0,0.3)]" />
          <div
            className="absolute -left-[24px] -top-[24px] h-[48px] w-[48px] rounded-full bg-[linear-gradient(180deg,#ffffff,#d9d7e4)] shadow-[inset_0_1px_0_#fff,0_6px_16px_rgba(0,0,0,0.45)]"
            style={{ transform: `translate(${joy.kx}px, ${joy.ky}px)` }}
          />
        </div>
      )}
      {/* A drag that started too high: the stick's area glows for a moment. */}
      {!!zoneHint &&
        (() => {
          const z = stickZone(window.innerWidth > window.innerHeight);
          return (
            <div
              key={zoneHint}
              className="pointer-events-none absolute z-10 grid animate-[zone-flash_1400ms_ease-in-out_forwards] items-center justify-items-start rounded-t-[32px] bg-[linear-gradient(to_top,rgba(255,255,255,0.16),rgba(255,255,255,0.04))] shadow-[inset_0_1.5px_0_rgba(255,255,255,0.25)]"
              style={{
                left: `${z.left * 100}%`,
                top: `${z.top * 100}%`,
                width: `${z.w * 100}%`,
                height: `${z.h * 100}%`,
              }}
            >
              <p className="pl-6 text-[15px] font-semibold text-white [text-shadow:0_1px_8px_rgba(0,0,0,0.9)]">
                Drag down here to walk
              </p>
            </div>
          );
        })()}
      {/* First time on a phone: a ghost of the stick shows where your thumb goes. */}
      {!joy && !walked && !props.paused && !props.hidden && (
        <div className="pointer-events-none absolute bottom-[150px] left-[76px] z-10 sm:hidden">
          <div className="absolute -left-[60px] -top-[60px] grid h-[120px] w-[120px] place-items-center rounded-full bg-white/[0.05] shadow-[inset_0_0_0_1.5px_rgba(255,255,255,0.18)]">
            <div className="h-[52px] w-[52px] animate-[stick-hint_2.4s_ease-in-out_infinite] rounded-full bg-white/70" />
          </div>
          <p className="absolute -left-[70px] top-[68px] w-[140px] text-center text-[13px] font-semibold text-white/80 [text-shadow:0_1px_6px_rgba(0,0,0,0.8)]">
            Drag down here to walk
          </p>
        </div>
      )}
      {props.mapOpen && phone && (
        <PhoneMap
          places={props.places}
          font={state.current.r?.font ?? 'sans-serif'}
          at={{ x: state.current.x, y: state.current.y }}
          canWalk={!inJail()}
          onWalk={(x, y, place) => {
            goTo(x, y, place);
            props.onCloseMap();
          }}
          onClose={props.onCloseMap}
        />
      )}
      {props.mapOpen && !phone && (
        <div
          className="absolute inset-0 z-30 grid animate-[fade-in_200ms] place-items-center bg-black/55 p-3 backdrop-blur-[6px] sm:p-6"
          onPointerDown={(e) => e.target === e.currentTarget && props.onCloseMap()}
        >
          <div
            className="glass-strong flex max-h-full animate-[glass-in_380ms_cubic-bezier(.2,.9,.3,1)] flex-col overflow-hidden rounded-[28px] text-white"
            style={{
              width: `min(860px, 100%, calc((100dvh - 150px) * ${(CITY.w / CITY.h).toFixed(4)} + 24px))`,
            }}
          >
            <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-4">
              <div>
                <h2 className="font-display text-[24px] leading-none">Grand Theft Chog</h2>
                <p className="mt-1 text-[13px] text-label-2">Tap anywhere to walk there.</p>
              </div>
              <div className="hidden items-center gap-3 text-[12px] font-medium text-label-2 sm:flex">
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-sys-pink ring-2 ring-white" /> You
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-white/80 ring-2 ring-white" /> Players
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-sys-red" /> Getaway
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-sys-blue" /> Police
                </span>
              </div>
              <button
                onClick={props.onCloseMap}
                aria-label="Close the map"
                className="press grid h-8 w-8 shrink-0 place-items-center rounded-full bg-fill text-label-2 hover:text-white"
              >
                <X size={14} weight="bold" />
              </button>
            </div>
            <div ref={bigWrap} className="min-h-0 overflow-auto overscroll-contain px-3 pb-3">
              <canvas
                ref={bigRef}
                onClick={onMap}
                aria-label="Map of the city. Tap a spot to walk there."
                className="block w-full cursor-pointer rounded-[20px]"
                style={{ aspectRatio: `${CITY.w} / ${CITY.h}` }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

/** Jailed Chogs stand in rows in the jail yard, shuffling a little. */
function jailedPeople(list: Jailed[], now: number): (Person & { tap?: Tapped })[] {
  const jail = placeOf('jail')!;
  return list
    .filter((j) => j.until > Date.now())
    .slice(0, 27)
    .map((j, i) => {
      const col = i % 9;
      const row = Math.floor(i / 9);
      const sway = Math.sin(now / 1700 + i * 1.3) * 0.15;
      return {
        key: `jail${j.id}`,
        chog: j.id,
        name: j.name,
        color: color(j.gang).bg,
        ink: color(j.gang).fg,
        x: jail.x + 1 + col + sway,
        y: jail.y + jail.h + 0.8 + row * 0.9,
        face: (i % 2 ? -1 : 1) as -1 | 1,
        moving: false,
        npc: true,
        gang: j.gang,
        tap: { chog: j.id, name: j.name, gang: j.gang, player: false },
      };
    });
}

const MAP_GROUND: Record<number, string> = {
  [Ground.Road]: '#16151f',
  [Ground.Cross]: '#1d1c28',
  [Ground.Walk]: '#2a2937',
  [Ground.Prop]: '#2a2937',
  [Ground.Yard]: '#2f2a3d',
  [Ground.Grass]: '#1d3a2d',
  [Ground.Plaza]: '#363149',
  [Ground.Pen]: '#363645',
  [Ground.Block]: '#2a2937',
};

/** The buildings' pictures, for the maps. */
let mapArt: CityArt | null = null;
const artFor = (p: Place) => {
  mapArt ??= new CityArt(() => {});
  return mapArt.get(p.kind === 'gang' ? `gang-${p.id}` : p.kind === 'jail' ? 'jail' : 'practice');
};

/** Which part of the city (x, y) is in: a place id when you're at or beside it, else 'plaza' or 'street'. */
export function areaAt(x: number, y: number): string {
  for (const p of CITY.places)
    if (x >= p.x - 1 && x <= p.x + p.w + 1 && y >= p.y - 1 && y <= p.y + p.h + (p.kind === 'jail' ? 5 : 2))
      return p.id;
  const g = groundAt(Math.floor(x), Math.floor(y));
  return g === Ground.Plaza || g === Ground.Grass ? 'plaza' : 'street';
}

const bases = new Map<number, HTMLCanvasElement>();

function mapBase(k: number) {
  let b = bases.get(k);
  if (b) return b;
  b = document.createElement('canvas');
  b.width = Math.ceil(CITY.w * k);
  b.height = Math.ceil(CITY.h * k);
  const g = b.getContext('2d')!;
  for (let j = 0; j < CITY.h; j++)
    for (let i = 0; i < CITY.w; i++) {
      g.fillStyle = MAP_GROUND[CITY.ground[j * CITY.w + i]!] ?? '#000';
      g.fillRect(Math.floor(i * k), Math.floor(j * k), Math.ceil(k), Math.ceil(k));
    }
  bases.set(k, b);
  return b;
}

/** Paints the whole city at k px per tile: ground, buildings in their gang's colour, and everyone. */
function paintMap(
  g: CanvasRenderingContext2D,
  k: number,
  x: number,
  y: number,
  people: Person[],
  places: Record<string, PlaceLook>,
  now: number,
  goal?: { x: number; y: number },
) {
  // One pixel per tile, scaled up without smoothing: crisp at any zoom, and nothing to rebuild while pinching.
  g.imageSmoothingEnabled = false;
  g.drawImage(mapBase(1), 0, 0, CITY.w * k, CITY.h * k);
  g.imageSmoothingEnabled = true;
  const pulse = 0.5 + 0.5 * Math.sin(now / 300);
  for (const p of CITY.places) {
    const look = places[p.id];
    const c = p.kind === 'jail' ? '#6e6e86' : p.kind === 'training' ? '#34c79a' : (look?.color ?? '#555');
    const bx = p.x * k;
    const by = p.y * k;
    const bw = p.w * k;
    const bh = p.h * k;
    // A soft tinted plot in the gang's colour, then the building's own picture on it.
    g.save();
    g.globalAlpha = 0.32;
    g.fillStyle = c;
    g.beginPath();
    g.roundRect(bx - k * 0.3, by - k * 0.3, bw + k * 0.6, bh + k * 3.3, k * 1.1);
    g.fill();
    g.restore();
    const art = artFor(p);
    if (art) {
      const s = Math.min((bw + k * 0.4) / art.naturalWidth, (bh + k * 2.4) / art.naturalHeight);
      const w = art.naturalWidth * s;
      const h = art.naturalHeight * s;
      g.drawImage(art, bx + (bw - w) / 2, by + bh + k * 0.6 - h, w, h);
    } else {
      g.fillStyle = c;
      g.beginPath();
      g.roundRect(bx, by, bw, bh, k * 0.8);
      g.fill();
    }
    if (look?.mine) {
      g.strokeStyle = '#ff2d6a';
      g.lineWidth = Math.max(2, k * 0.35);
      g.beginPath();
      g.roundRect(bx - k * 0.3, by - k * 0.3, bw + k * 0.6, bh + k * 3.3, k * 1.1);
      g.stroke();
    }
    if (look?.alarm) {
      g.strokeStyle = `rgba(255,69,58,${0.4 + pulse * 0.6})`;
      g.lineWidth = Math.max(2, k * 0.5);
      g.beginPath();
      g.roundRect(bx - k * 0.7, by - k * 0.7, bw + k * 1.4, bh + k * 4.1, k * 1.4);
      g.stroke();
    }
  }
  const flash = Math.floor(now / 250) % 2 === 0;
  for (const p of people) {
    if (p.me) continue;
    // Police flash red and blue; anyone with a bag is a big red dot; players have a white ring.
    const r = Math.max(2, k * (p.cop ? 0.55 : p.bag ? 0.8 : p.npc ? 0.32 : 0.5));
    g.fillStyle = p.cop
      ? flash
        ? '#ff453a'
        : '#0a84ff'
      : p.bag
        ? '#ff453a'
        : p.npc
          ? 'rgba(255,255,255,0.4)'
          : p.color;
    g.beginPath();
    g.arc(p.x * k, p.y * k, r, 0, Math.PI * 2);
    g.fill();
    if (!p.npc && !p.cop) {
      g.strokeStyle = '#ffffff';
      g.lineWidth = Math.max(1, k * 0.15);
      g.stroke();
    }
  }
  if (goal) {
    g.strokeStyle = '#ffd60a';
    g.lineWidth = Math.max(2, k * 0.35);
    g.beginPath();
    g.arc(goal.x * k, goal.y * k, Math.max(5, k * (1.2 + pulse * 0.5)), 0, Math.PI * 2);
    g.stroke();
  }
  // You: a pink dot with a white ring and a halo breathing round it, like "you are here" on a map.
  g.fillStyle = `rgba(255,45,106,${0.18 + pulse * 0.14})`;
  g.beginPath();
  g.arc(x * k, y * k, Math.max(8, k * (1.6 + pulse * 0.5)), 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#ffffff';
  g.beginPath();
  g.arc(x * k, y * k, Math.max(5, k * 0.95), 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#ff2d6a';
  g.beginPath();
  g.arc(x * k, y * k, Math.max(3.5, k * 0.68), 0, Math.PI * 2);
  g.fill();
}

const LOCAL_K = 8;
let layer: HTMLCanvasElement | null = null;

/** The city at minimap scale, redrawn a few times a second. */
function drawMap(
  x: number,
  y: number,
  people: Person[],
  places: Record<string, PlaceLook>,
  now: number,
  goal?: { x: number; y: number },
) {
  if (!layer) {
    layer = document.createElement('canvas');
    layer.width = CITY.w * LOCAL_K;
    layer.height = CITY.h * LOCAL_K;
  }
  paintMap(layer.getContext('2d')!, LOCAL_K, x, y, people, places, now, goal);
  return layer;
}

const miniCanvas = () => document.getElementById('city-minimap') as HTMLCanvasElement | null;

/** The round minimap: about 30 tiles round you. */
function drawLocal(cv: HTMLCanvasElement | null, src: HTMLCanvasElement, x: number, y: number) {
  if (!cv) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const size = Math.round(cv.clientWidth * dpr);
  if (!size) return;
  if (cv.width !== size) {
    cv.width = size;
    cv.height = size;
  }
  const g = cv.getContext('2d')!;
  const span = 30 * LOCAL_K;
  g.fillStyle = '#0b0918';
  g.fillRect(0, 0, size, size);
  g.imageSmoothingEnabled = true;
  g.drawImage(src, x * LOCAL_K - span / 2, y * LOCAL_K - span / 2, span, span, 0, 0, size, size);
}

/** The big map, with every building's name on it. */
/** The phone map's view: zoom (1 = the whole city fits), offset in CSS px, and the building picked. */
export interface MapView {
  zoom: number;
  tx: number;
  ty: number;
  sel: string | null;
}

/** CSS px per tile with the whole city fitting a cw by ch box. */
export const mapFit = (cw: number, ch: number) => Math.min(cw / CITY.w, ch / CITY.h);

function drawBig(
  cv: HTMLCanvasElement | null,
  places: Record<string, PlaceLook>,
  font: string,
  now: number,
  view?: MapView,
) {
  if (!cv) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(cv.clientWidth * dpr);
  if (!w) return;
  let k: number;
  const g = cv.getContext('2d')!;
  if (view) {
    // The phone map: the canvas fills its box and the city is zoomed and slid inside it.
    const h = Math.round(cv.clientHeight * dpr);
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    k = mapFit(cv.clientWidth, cv.clientHeight) * view.zoom * dpr;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#0b0918';
    g.fillRect(0, 0, w, h);
    g.translate(Math.round(view.tx * dpr), Math.round(view.ty * dpr));
  } else {
    k = w / CITY.w;
    if (cv.width !== w) {
      cv.width = w;
      cv.height = Math.round(CITY.h * k);
    }
  }
  // Redraw at this size from the last frame's people (kept on the layer's paint call).
  paintMap(g, k, lastAt.x, lastAt.y, lastAt.people, places, now);
  const sel = view?.sel ? CITY.places.find((p) => p.id === view.sel) : undefined;
  if (sel) {
    g.strokeStyle = '#ffffff';
    g.lineWidth = Math.max(2 * dpr, k * 0.4);
    g.beginPath();
    g.roundRect(sel.x * k - k * 0.6, sel.y * k - k * 0.6, sel.w * k + k * 1.2, sel.h * k + k * 3.9, k * 1.3);
    g.stroke();
  }
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  // Names fit their block whatever the size: when the whole city fits a phone the word "Gang" is dropped
  // ("Lazoor Gang" reads "Lazoor") and the rank sits in its own little badge; zoomed in, the full names show.
  const narrow = (k / dpr) * CITY.w < 600;
  const nameOf = (p: (typeof CITY.places)[number]) => {
    const n = p.kind === 'jail' ? 'Jail' : p.kind === 'training' ? 'Practice' : (places[p.id]?.name ?? '');
    return narrow ? n.replace(/ Gang$/, '') : n;
  };
  // One size for every name: the largest that lets the longest one fit its block (never below 10 CSS px).
  let size = Math.round(Math.max(12 * dpr, k * 1.05));
  const fits = () =>
    CITY.places.every((p) => {
      const look = places[p.id];
      const rank = look && p.kind === 'gang' && !narrow ? `${look.rank}  ` : '';
      return g.measureText(rank + nameOf(p)).width + size * 1.1 <= p.w * k * 1.12;
    });
  g.font = `700 ${size}px ${font}`;
  while (size > 10 * dpr && !fits()) {
    size -= 1;
    g.font = `700 ${size}px ${font}`;
  }
  for (const p of CITY.places) {
    const look = places[p.id];
    const name = nameOf(p);
    const cx = (p.x + p.w / 2) * k;
    const ly = (p.y + p.h + 2.2) * k;
    const room = p.w * k * 1.12;
    g.font = `700 ${size}px ${font}`;
    const rank = look && p.kind === 'gang' ? look.rank : 0;
    const label = rank && !narrow ? `${rank}  ${name}` : name;
    const w = Math.min(room, g.measureText(label).width + size * 1.2);
    const h = size * 1.65;
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.5)';
    g.shadowBlur = 8;
    g.fillStyle = look?.mine ? 'rgba(255,45,106,0.95)' : 'rgba(22,20,34,0.86)';
    g.beginPath();
    g.roundRect(cx - w / 2, ly - h / 2, w, h, h / 2);
    g.fill();
    g.restore();
    g.fillStyle = '#ffffff';
    g.fillText(label, cx, ly + 0.5, w - size * 0.5);
    if (rank && narrow) {
      // The rank as a badge on the block's top-left corner.
      const r = Math.round(9 * dpr);
      const bx = p.x * k + r * 0.6;
      const by = p.y * k + r * 0.6;
      g.fillStyle = rank <= 3 ? '#ffd60a' : 'rgba(22,20,34,0.9)';
      g.beginPath();
      g.arc(bx, by, r, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = rank <= 3 ? '#111111' : '#ffffff';
      g.font = `800 ${Math.round(10 * dpr)}px ${font}`;
      g.fillText(String(rank), bx, by + 0.5);
    }
  }
  if (view) g.setTransform(1, 0, 0, 1, 0, 0);
}

const money = (n: number) => `$${n.toLocaleString('en-US')}`;
const lastAt = { x: 0, y: 0, people: [] as Person[] };

/** The phone map's canvas and view, so the city's frame loop can keep its people moving. */
const phoneMap: { cv: HTMLCanvasElement | null; view: MapView; font: string } = {
  cv: null,
  view: { zoom: 1, tx: 0, ty: 0, sel: null },
  font: 'sans-serif',
};

/**
 * The map on a phone: the whole screen, like a maps app. Pinch to zoom, drag to look round, double-tap to zoom
 * in. Tapping a building picks it (a card at the bottom says what it is, with a button to walk there) rather
 * than walking off at once, so a slip of the thumb doesn't send you across the city.
 */
function PhoneMap(props: {
  places: Record<string, PlaceLook>;
  font: string;
  /** Where you are (tiles). */
  at: { x: number; y: number };
  canWalk: boolean;
  onWalk: (x: number, y: number, place: string | null) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const [sel, setSel] = useState<{ id: string | null; x: number; y: number } | null>(null);
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const gest = useRef<{
    x: number;
    y: number;
    tx: number;
    ty: number;
    zoom: number;
    dist: number;
    moved: boolean;
    pinched: boolean;
  } | null>(null);
  const lastTap = useRef(0);
  const anim = useRef(0);

  const size = () => {
    const b = box.current!.getBoundingClientRect();
    return { w: b.width, h: b.height, left: b.left, top: b.top };
  };
  // Keep the city on screen: centred on an axis where it's smaller than the screen, edge to edge otherwise.
  const clamp = (v: MapView) => {
    const { w, h } = size();
    const k = mapFit(w, h) * v.zoom;
    const mw = CITY.w * k;
    const mh = CITY.h * k;
    v.tx = mw <= w ? (w - mw) / 2 : Math.min(0, Math.max(w - mw, v.tx));
    v.ty = mh <= h ? (h - mh) / 2 : Math.min(0, Math.max(h - mh, v.ty));
  };
  const draw = () => drawBig(cv.current, props.places, props.font, performance.now(), phoneMap.view);
  /** Zoom to `zoom` keeping the screen point (sx, sy) still. */
  const zoomAt = (zoom: number, sx: number, sy: number, from = phoneMap.view) => {
    const { w, h } = size();
    const f = mapFit(w, h);
    const z = Math.max(1, Math.min(4, zoom));
    const wx = (sx - from.tx) / (f * from.zoom);
    const wy = (sy - from.ty) / (f * from.zoom);
    return { ...phoneMap.view, zoom: z, tx: sx - wx * f * z, ty: sy - wy * f * z };
  };
  const animateTo = (to: MapView) => {
    cancelAnimationFrame(anim.current);
    clamp(to);
    const from = { ...phoneMap.view };
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / 280);
      const e = 1 - Math.pow(1 - t, 3);
      phoneMap.view = {
        ...phoneMap.view,
        zoom: from.zoom + (to.zoom - from.zoom) * e,
        tx: from.tx + (to.tx - from.tx) * e,
        ty: from.ty + (to.ty - from.ty) * e,
      };
      draw();
      if (t < 1) anim.current = requestAnimationFrame(step);
    };
    anim.current = requestAnimationFrame(step);
  };

  useEffect(() => {
    phoneMap.cv = cv.current;
    phoneMap.font = props.font;
    // Open like a maps app: close enough to read every name, centred on you; pinch out for the whole city.
    {
      const { w, h } = size();
      // At least tall enough to fill the screen top to bottom, so there are no empty bands.
      const zoom = Math.min(4, Math.max(1.6, h / CITY.h / mapFit(w, h)));
      const k = mapFit(w, h) * zoom;
      phoneMap.view = { zoom, tx: w / 2 - props.at.x * k, ty: h / 2 - props.at.y * k, sel: null };
    }
    clamp(phoneMap.view);
    draw();
    const ro = new ResizeObserver(() => {
      clamp(phoneMap.view);
      draw();
    });
    ro.observe(box.current!);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(anim.current);
      phoneMap.cv = null;
    };
  }, []);

  const pick = (sx: number, sy: number) => {
    const { w, h } = size();
    const k = mapFit(w, h) * phoneMap.view.zoom;
    const x = (sx - phoneMap.view.tx) / k;
    const y = (sy - phoneMap.view.ty) / k;
    if (x < 0 || y < 0 || x > CITY.w || y > CITY.h) {
      setSel(null);
      phoneMap.view.sel = null;
      return draw();
    }
    const place = CITY.places.find(
      (pl) => x >= pl.x - 1 && x < pl.x + pl.w + 1 && y >= pl.y - 1 && y < pl.y + pl.h + 3,
    );
    setSel(place ? { id: place.id, x: place.door.x, y: place.door.y } : { id: null, x, y });
    phoneMap.view.sel = place?.id ?? null;
    navigator.vibrate?.(4);
    draw();
  };

  const place = sel?.id ? CITY.places.find((p) => p.id === sel.id) : undefined;
  const look = place ? props.places[place.id] : undefined;
  const title = !sel
    ? null
    : !place
      ? 'This spot'
      : place.kind === 'jail'
        ? 'Jail'
        : place.kind === 'training'
          ? 'Practice vault'
          : (look?.name ?? place.id);

  return (
    <div className="fixed inset-0 z-30 flex animate-[fade-in_200ms] flex-col bg-[#0b0918] text-white">
      <div className="flex items-center justify-between gap-3 px-4 pb-2 pt-[max(14px,env(safe-area-inset-top))]">
        <h2 className="font-display text-[26px] leading-none">Grand Theft Chog</h2>
        <button
          onClick={props.onClose}
          aria-label="Close the map"
          className="press grid h-9 w-9 shrink-0 place-items-center rounded-full bg-fill text-label-2"
        >
          <X size={15} weight="bold" />
        </button>
      </div>
      <div
        ref={box}
        className="relative min-h-0 flex-1 touch-none select-none overflow-hidden"
        onPointerDown={(e) => {
          cancelAnimationFrame(anim.current);
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* gone */
          }
          const { left, top } = size();
          pts.current.set(e.pointerId, { x: e.clientX - left, y: e.clientY - top });
          const ps = [...pts.current.values()];
          const v = phoneMap.view;
          if (ps.length === 1)
            gest.current = {
              x: ps[0]!.x,
              y: ps[0]!.y,
              tx: v.tx,
              ty: v.ty,
              zoom: v.zoom,
              dist: 0,
              moved: false,
              pinched: false,
            };
          else if (ps.length === 2 && gest.current) {
            const [a, b] = ps as [{ x: number; y: number }, { x: number; y: number }];
            Object.assign(gest.current, {
              x: (a.x + b.x) / 2,
              y: (a.y + b.y) / 2,
              tx: v.tx,
              ty: v.ty,
              zoom: v.zoom,
              dist: Math.hypot(a.x - b.x, a.y - b.y),
              pinched: true,
              moved: true,
            });
          }
        }}
        onPointerMove={(e) => {
          if (!pts.current.has(e.pointerId) || !gest.current) return;
          const { left, top } = size();
          pts.current.set(e.pointerId, { x: e.clientX - left, y: e.clientY - top });
          const ps = [...pts.current.values()];
          const gs = gest.current;
          const start = { ...phoneMap.view, zoom: gs.zoom, tx: gs.tx, ty: gs.ty };
          if (ps.length >= 2) {
            const [a, b] = ps as [{ x: number; y: number }, { x: number; y: number }];
            const mx = (a.x + b.x) / 2;
            const my = (a.y + b.y) / 2;
            const z = zoomAt(
              (gs.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / Math.max(1, gs.dist),
              gs.x,
              gs.y,
              start,
            );
            z.tx += mx - gs.x;
            z.ty += my - gs.y;
            clamp(z);
            phoneMap.view = z;
          } else if (!gs.pinched) {
            const p = ps[0]!;
            if (!gs.moved && Math.hypot(p.x - gs.x, p.y - gs.y) < 7) return;
            gs.moved = true;
            const v = { ...start, tx: gs.tx + p.x - gs.x, ty: gs.ty + p.y - gs.y };
            clamp(v);
            phoneMap.view = v;
          }
          draw();
        }}
        onPointerUp={(e) => {
          const p = pts.current.get(e.pointerId);
          pts.current.delete(e.pointerId);
          const gs = gest.current;
          if (pts.current.size === 0) gest.current = null;
          if (!p || !gs || gs.moved || gs.pinched) return;
          const now = performance.now();
          if (now - lastTap.current < 280) {
            // Double-tap: zoom in there, or back out to the whole city.
            lastTap.current = 0;
            const v = phoneMap.view;
            animateTo(v.zoom < 1.6 ? zoomAt(2.4, p.x, p.y) : { ...v, zoom: 1 });
            return;
          }
          lastTap.current = now;
          pick(p.x, p.y);
        }}
        onPointerCancel={(e) => {
          pts.current.delete(e.pointerId);
          if (pts.current.size === 0) gest.current = null;
        }}
      >
        <canvas ref={cv} className="absolute inset-0 h-full w-full" aria-label="Map of the city" />
      </div>

      {/* Bottom: what you picked, or the key to the dots. */}
      <div className="px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2">
        {sel ? (
          <div
            key={`${sel.id}${sel.x}`}
            className="glass-strong flex animate-[slide-up_360ms_cubic-bezier(.32,.72,0,1)] items-center gap-3 rounded-[24px] p-3"
          >
            {place?.kind === 'gang' && place.gang ? (
              <img
                src={`/art/city/small/gang-${place.gang}.webp`}
                alt=""
                className="h-14 w-16 shrink-0 object-contain"
              />
            ) : (
              <span className="grid h-14 w-14 shrink-0 place-items-center rounded-[16px] bg-white/[0.08] font-display text-[22px]">
                {place?.kind === 'jail' ? '⛓' : place?.kind === 'training' ? '★' : '•'}
              </span>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate font-display text-[19px] leading-tight">{title}</p>
              <p className="truncate text-[13px] text-label-2">
                {look
                  ? `#${look.rank} richest · ${money(look.cash)}${look.mine ? ' · your gang' : ''}${look.alarm ? ' · being robbed!' : ''}`
                  : place?.kind === 'jail'
                    ? 'Caught robbers sit here'
                    : place?.kind === 'training'
                      ? 'Learn to rob, no risk'
                      : 'Somewhere on the streets'}
              </p>
            </div>
            <button
              onClick={() => props.onWalk(sel.x, sel.y, sel.id)}
              disabled={!props.canWalk}
              className="btn btn-sm btn-primary press shrink-0 disabled:opacity-40"
            >
              Walk there
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 px-1 py-2 text-[12px] font-medium text-label-2">
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-sys-pink ring-2 ring-white" /> You
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-white/80 ring-2 ring-white" /> Players
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-sys-red" /> Getaway
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-sys-blue" /> Police
            </span>
            <span className="text-label-3">Pinch to zoom</span>
          </div>
        )}
      </div>
    </div>
  );
}
