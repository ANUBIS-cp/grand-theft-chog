import { GANG_IDS, canJoinGang, getChog, looksLike, pickFaces, type GangId } from '@chog-city/data';
import { chogInfo, dayOf, hauntedVault } from '@chog-city/game';
import {
  JAIL_MS,
  JAIL_TIER,
  REVENGE_MS,
  RUN_MAX_MS,
  START_CASH,
  HOUR_MS,
  buildLevel,
  takeCap,
  tickVault,
  decodeInputs,
  maxTicks,
  powersFor,
  settle,
  tierFor,
  tierNow,
  GUARD_MS,
  GUARD_PRICE,
  BUST_FINE,
  vaultDef,
  type PowerId,
} from '@chog-city/game/heist';
import { validTrack, type GetawayTrack } from '@chog-city/game/city';
import { decodeLock, replayLock } from '@chog-city/game/lock';
import {
  RUSH_JAIL_ID,
  decodeRushInputs,
  rushMap,
  rushMapFor,
  rushMaxSteps,
  rushRules,
  rushSeed,
  settleRush,
  type DefenderLog,
} from '@chog-city/game/rush';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { chogBurns, gangVaults, heistChogs, heistRuns, type Db } from './db/index.ts';
import { eventBonus } from './events.ts';
import { notifyRaid } from './push.ts';
import { canControl } from './ownership.ts';

// The gang war on the server: vault balances, who may start a heist, and settling a finished one by
// replaying its inputs (the browser never says how much it took; the server works it out).

export type HeistError =
  | 'not-yours'
  | 'no-gang'
  | 'bad-gang'
  | 'jailed'
  | 'own-gang'
  | 'done-today'
  | 'no-run'
  | 'finished'
  | 'too-late'
  | 'bad-inputs'
  | 'bad-level'
  | 'already'
  | 'too-poor'
  | 'not-in-jail'
  | 'not-your-gang'
  | 'live'
  | 'locked'
  | 'no-lock'
  // The cash truck: more bags than one truck carries
  | 'too-many'
  // $CHOG burns
  | 'no-chog'
  | 'bad-line'
  | 'own-chog'
  | 'burn-not-found'
  | 'burn-failed'
  | 'burn-too-small'
  | 'burn-too-old'
  | 'burn-used';

/** Marks a run that defenders joined: only the live server can finish it. */
const LIVE = 'live';

/** How long a building's alarm stays on without the robbery finishing. */
const ALARM_MS = 3 * 60_000;

/** A getaway nobody reported on is banked after this long (a live server failure shouldn't cost you). */
/** Extra cash for the gang that catches a Chog with a Wanted poster on it. */
export const POSTER_BOUNTY = 100;
export const GETAWAY_MS = 5 * 60_000;
/** Getting caught on the way home costs the same fine as getting caught inside. */
const GETAWAY_FINE = BUST_FINE;

export class HeistRefused extends Error {
  constructor(readonly code: HeistError) {
    super(code);
  }
}

export async function ensureVaults(db: Db): Promise<void> {
  await db
    .insert(gangVaults)
    .values(GANG_IDS.map((gang) => ({ gang, cash: START_CASH })))
    .onConflictDoNothing();
}

export async function vaultCash(db: Db): Promise<Record<GangId, number>> {
  const v = await vaults(db);
  return Object.fromEntries(GANG_IDS.map((g) => [g, v[g].cash])) as Record<GangId, number>;
}

/**
 * Runs each vault's upkeep and refill for every whole hour since it was last ticked (the worker calls this every
 * minute). A vault that was never ticked starts counting now. Returns how many vaults changed.
 */
export async function tickVaults(db: Db, now: number): Promise<number> {
  const hour = new Date(Math.floor(now / HOUR_MS) * HOUR_MS);
  await ensureVaults(db);
  return db.transaction(async (tx) => {
    const due = await tx
      .select()
      .from(gangVaults)
      .where(or(isNull(gangVaults.tickedAt), lt(gangVaults.tickedAt, hour)))
      .orderBy(gangVaults.gang)
      .for('update');
    let changed = 0;
    for (const v of due) {
      const hours = v.tickedAt ? Math.floor((hour.getTime() - v.tickedAt.getTime()) / HOUR_MS) : 0;
      const cash = tickVault(v.cash, hours);
      if (cash !== v.cash) changed++;
      await tx
        .update(gangVaults)
        .set(cash !== v.cash ? { cash, tickedAt: hour, updatedAt: new Date(now) } : { tickedAt: hour })
        .where(eq(gangVaults.gang, v.gang));
    }
    return changed;
  });
}

export interface VaultState {
  cash: number;
  /** Defence bought by members, and until when. */
  level: number;
  until: number | null;
  by: number | null;
}

export async function vaults(db: Db): Promise<Record<GangId, VaultState>> {
  await ensureVaults(db);
  const rows = await db.select().from(gangVaults);
  return Object.fromEntries(
    rows.map((r) => [
      r.gang,
      { cash: r.cash, level: r.guardLevel, until: r.guardUntil?.getTime() ?? null, by: r.guardBy },
    ]),
  ) as Record<GangId, VaultState>;
}

/**
 * A gang's guards: its members who catch the most robbers, topped up with Chogs that clearly wear the gang's
 * look. Only Chogs that visibly wear it guard (a Durag Gang guard has a durag on), so a member who joined by a
 * smaller trait doesn't stand guard.
 */
export async function guardsFor(db: Db, gang: GangId, n: number): Promise<number[]> {
  const members = await db
    .select({ id: heistChogs.id })
    .from(heistChogs)
    .where(eq(heistChogs.gang, gang))
    .orderBy(desc(heistChogs.catches), desc(heistChogs.escapes), heistChogs.id)
    .limit(n * 4);
  const out = members
    .filter((m) => {
      const c = getChog(m.id);
      return !!c && looksLike(c, gang);
    })
    .slice(0, n)
    .map((m) => m.id);
  return [...out, ...pickFaces(gang, n - out.length, out)];
}

export async function heistRecord(db: Db, chogId: number) {
  const [r] = await db.select().from(heistChogs).where(eq(heistChogs.id, chogId));
  if (!r) return null;
  // Gangs follow what a Chog visibly wears (15 Oct): one picked under the old rules that it no longer fits
  // doesn't count, and its owner picks again.
  const chog = getChog(chogId);
  return r.gang && chog && !canJoinGang(chog, r.gang) ? { ...r, gang: null } : r;
}

export async function setGang(db: Db, address: string, chogId: number, gang: GangId): Promise<void> {
  if (!(await canControl(db, address, chogId))) throw new HeistRefused('not-yours');
  const chog = getChog(chogId);
  if (!chog || !canJoinGang(chog, gang)) throw new HeistRefused('bad-gang');
  const current = await heistRecord(db, chogId);
  if (current?.gang) throw new HeistRefused('bad-gang');
  await db
    .insert(heistChogs)
    .values({ id: chogId, gang })
    .onConflictDoUpdate({ target: heistChogs.id, set: { gang } });
}

/** Gangs that robbed `gang` in the last day: hitting them back pays a bonus. */
export async function revengeTargets(db: Db, gang: GangId, now: number): Promise<GangId[]> {
  const rows = await db
    .selectDistinct({ gang: heistRuns.gang })
    .from(heistRuns)
    .where(
      and(
        eq(heistRuns.target, gang),
        eq(heistRuns.result, 'escaped'),
        isNull(heistRuns.prisoner),
        gt(heistRuns.finishedAt, new Date(now - REVENGE_MS)),
      ),
    );
  return rows.map((r) => r.gang);
}

/** Which rival vaults this Chog has already hit today. */
export async function hitToday(db: Db, chogIds: number[], now: number): Promise<Map<number, GangId[]>> {
  const out = new Map<number, GangId[]>();
  if (!chogIds.length) return out;
  const rows = await db
    .select({ chogId: heistRuns.chogId, target: heistRuns.target })
    .from(heistRuns)
    .where(
      and(inArray(heistRuns.chogId, chogIds), eq(heistRuns.day, dayOf(now)), isNull(heistRuns.prisoner)),
    );
  for (const r of rows) out.set(r.chogId, [...(out.get(r.chogId) ?? []), r.target]);
  return out;
}

export interface StartedRun {
  id: string;
  vault: string;
  tier: number;
  target: GangId;
  revenge: boolean;
  /** Halloween: lights out and a phantom in the vault. */
  haunted: boolean;
  powers: PowerId[];
  guards: number[];
}

export async function startRun(
  db: Db,
  {
    address,
    chogId,
    target,
    now,
    again = false,
  }: {
    address: string;
    chogId: number;
    target: GangId;
    now: number;
    /** The owner's wallets, filming: the same vault again the same day. Jail still counts. */
    again?: boolean;
  },
): Promise<StartedRun> {
  if (!(await canControl(db, address, chogId))) throw new HeistRefused('not-yours');
  const me = await heistRecord(db, chogId);
  if (!me?.gang) throw new HeistRefused('no-gang');
  if (me.jailedUntil && me.jailedUntil.getTime() > now) throw new HeistRefused('jailed');
  if (target === me.gang || !GANG_IDS.includes(target)) throw new HeistRefused('own-gang');
  if (!again && (await hitToday(db, [chogId], now)).get(chogId)?.includes(target))
    throw new HeistRefused('done-today');
  const v = (await vaults(db))[target];
  const tier = tierNow(v.cash, v, now);
  const run: StartedRun = {
    id: randomBytes(12).toString('base64url'),
    vault: rushMapFor(target).id,
    tier,
    target,
    revenge: (await revengeTargets(db, me.gang, now)).includes(target),
    haunted: hauntedVault(target, now),
    powers: powersFor(chogInfo(chogId).skills),
    guards: await guardsFor(db, target, rushRules(tier).guards),
  };
  await db.insert(heistRuns).values({
    id: run.id,
    chogId,
    player: address.toLowerCase(),
    gang: me.gang,
    target,
    day: dayOf(now),
    vault: run.vault,
    tier,
    revenge: run.revenge,
    haunted: run.haunted,
    powers: run.powers,
    guards: run.guards,
    startedAt: new Date(now),
  });
  return run;
}

/**
 * Stage 1, the break-in: the taps on the vault door's lock, replayed from the run's seed. A clean one is quiet;
 * a slow or sloppy one is loud (the chase starts with the alarm ringing). Then the building's alarm lights
 * up for the whole city: the robber is inside.
 */
export async function lockRun(
  db: Db,
  { address, runId, inputs: text, now }: { address: string; runId: string; inputs: string; now: number },
): Promise<{ loud: boolean; chog: number; run: StartedRun }> {
  const [run] = await db.select().from(heistRuns).where(eq(heistRuns.id, runId));
  if (!run || run.player !== address.toLowerCase() || run.prisoner !== null) throw new HeistRefused('no-run');
  if (run.finishedAt) throw new HeistRefused('finished');
  if (run.lock !== null) throw new HeistRefused('locked');
  if (now - run.startedAt.getTime() > RUN_MAX_MS) throw new HeistRefused('too-late');
  const inputs = decodeLock(text);
  if (!inputs) throw new HeistRefused('bad-inputs');
  const loud = !replayLock(run.target as GangId, rushSeed(run.id), inputs).quiet;
  const done = await db
    .update(heistRuns)
    .set({ lock: text, loud })
    .where(and(eq(heistRuns.id, run.id), isNull(heistRuns.lock)))
    .returning({ id: heistRuns.id });
  if (!done.length) throw new HeistRefused('locked');
  // Lights the alarm on the target's building for everyone in the city.
  await db
    .execute(
      sql`select pg_notify('city', ${JSON.stringify({ alarm: run.target, gang: run.gang, chog: run.chogId, run: run.id })})`,
    )
    .catch(() => undefined);
  // And buzzes the robbed gang's phones (not waited for: the robber shouldn't wait on it).
  void notifyRaid(db, {
    target: run.target as GangId,
    gang: run.gang,
    chogId: run.chogId,
    robber: run.player,
    runId: run.id,
    now,
  }).catch(() => undefined);
  return {
    loud,
    chog: run.chogId,
    run: {
      id: run.id,
      vault: run.vault,
      tier: run.tier,
      target: run.target as GangId,
      revenge: run.revenge,
      haunted: run.haunted,
      powers: run.powers as PowerId[],
      guards: run.guards as number[],
    },
  };
}

/** Vaults being robbed right now (runs started in the last few minutes and not finished). */
export async function robbing(
  db: Db,
  now: number,
): Promise<{ target: GangId; gang: GangId; chog: number; since: number; run: string }[]> {
  const rows = await db
    .select({
      run: heistRuns.id,
      target: heistRuns.target,
      gang: heistRuns.gang,
      chog: heistRuns.chogId,
      at: heistRuns.startedAt,
    })
    .from(heistRuns)
    .where(
      and(
        isNull(heistRuns.finishedAt),
        isNull(heistRuns.prisoner),
        isNotNull(heistRuns.lock),
        gt(heistRuns.startedAt, new Date(now - ALARM_MS)),
      ),
    );
  return rows.map((r) => ({
    target: r.target as GangId,
    gang: r.gang as GangId,
    chog: r.chog,
    since: r.at.getTime(),
    run: r.run,
  }));
}

export interface FinishedRun {
  result: 'escaped' | 'busted';
  carried: number;
  score: number;
  moved: number;
  caughtBy: number | null;
  jailedUntil: number | null;
  revenge: boolean;
  target: GangId;
  /** Out of the vault with a bag: it's only yours once you carry it home through the city (stage 3). */
  getaway?: { bag: number; from: GangId; home: GangId; chog: number; tier: number; wanted: boolean };
}

/**
 * Replays a run from its key presses: Cash Rush runs (map ids "rush-...") with the run's seed, and the old
 * stealth runs that were started before the switch with their own rules.
 */
function replayRun(
  run: {
    vault: string;
    tier: number;
    powers: unknown;
    prisoner: number | null;
    revenge: boolean;
    loud: boolean;
    haunted: boolean;
    id: string;
    startedAt: Date;
  },
  text: string,
  vaultHas: number,
  robberHas: number,
  defenders: DefenderLog[] = [],
): { state: { phase: string; carried: number; score: number; caughtBy: number | null }; moved: number } {
  const powers = run.powers as PowerId[];
  const map = rushMap(run.vault);
  if (map) {
    const inputs = decodeRushInputs(text);
    if (!inputs || inputs.length > rushMaxSteps(map)) throw new HeistRefused('bad-inputs');
    const rules = rushRules(run.tier, run.prisoner !== null, run.loud, run.startedAt.getTime(), run.haunted);
    return settleRush(
      map,
      rules,
      powers,
      inputs,
      rushSeed(run.id),
      vaultHas,
      robberHas,
      run.revenge,
      defenders,
    );
  }
  const def = vaultDef(run.vault);
  if (!def) throw new HeistRefused('no-run');
  const inputs = decodeInputs(text);
  const built = buildLevel(def, run.tier);
  if (!inputs || inputs.length > maxTicks(built)) throw new HeistRefused('bad-inputs');
  return settle(built, powers, inputs, vaultHas, robberHas, run.revenge);
}

/**
 * Settles a raid the live server ran, with real defenders in it. The live server's message is signed (the
 * web app checks that before calling this), and the run is still replayed here from its key presses.
 */
export function finishLiveRun(
  db: Db,
  args: { runId: string; inputs: string; defenders: DefenderLog[]; now: number },
): Promise<FinishedRun> {
  return finishRun(db, { address: null, ...args });
}

export async function finishRun(
  db: Db,
  {
    address,
    runId,
    inputs: text,
    now,
    defenders = [],
  }: { address: string | null; runId: string; inputs: string; now: number; defenders?: DefenderLog[] },
): Promise<FinishedRun> {
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(heistRuns).where(eq(heistRuns.id, runId)).for('update');
    // address null: the signed live server, which may finish anyone's raid.
    if (!run || (address !== null && run.player !== address.toLowerCase())) throw new HeistRefused('no-run');
    if (run.finishedAt) throw new HeistRefused('finished');
    if (address !== null && run.inputs === LIVE) throw new HeistRefused('live');
    if (run.lock === null && run.prisoner === null) throw new HeistRefused('no-lock');
    if (now - run.startedAt.getTime() > RUN_MAX_MS) throw new HeistRefused('too-late');
    // Lock both vaults in a fixed order so two runs settling at once can't deadlock.
    const pair = [run.gang, run.target].sort();
    const vaults = await tx
      .select()
      .from(gangVaults)
      .where(inArray(gangVaults.gang, pair))
      .orderBy(gangVaults.gang)
      .for('update');
    const cash = Object.fromEntries(vaults.map((v) => [v.gang, v.cash])) as Record<string, number>;
    // A break-out moves no cash: it's settled as if both vaults were empty.
    const breakout = run.prisoner !== null;
    const vaultHas = breakout ? 0 : (cash[run.target] ?? 0);
    const robberHas = breakout ? 0 : (cash[run.gang] ?? 0);
    const replayed = replayRun(run, text, vaultHas, robberHas, defenders);
    const { state } = replayed;
    const escaped = state.phase === 'escaped';
    // Judging-week events (events.ts): the election's winners and Halloween take a bigger haul.
    const bonus =
      escaped && !breakout
        ? await eventBonus(tx as unknown as Db, run.chogId, run.gang, run.startedAt.getTime())
        : 0;
    const haul = bonus
      ? Math.min(vaultHas, Math.floor((replayed.moved * (100 + bonus)) / 100))
      : replayed.moved;
    // One robbery takes a share of the vault at most (an event's bonus raises it too), so a near-empty gang isn't
    // worth farming. Caught, you pay back what you could have taken, plus the fine, never more.
    const cap = Math.floor((takeCap(vaultHas, run.revenge) * (100 + bonus)) / 100);
    const moved = breakout
      ? haul
      : escaped
        ? Math.min(haul, cap)
        : Math.min(robberHas, Math.min(state.carried, cap) + BUST_FINE);
    // Out with cash: the bag leaves the vault now (it can't be spent twice) and reaches your gang's vault
    // only when you carry it home.
    const bagged = escaped && !breakout && moved > 0;
    const [from, to] = escaped ? [run.target, run.gang] : [run.gang, run.target];
    if (moved > 0) {
      await tx
        .update(gangVaults)
        .set({ cash: sql`${gangVaults.cash} - ${moved}`, updatedAt: new Date(now) })
        .where(eq(gangVaults.gang, from));
      if (!bagged)
        await tx
          .update(gangVaults)
          .set({ cash: sql`${gangVaults.cash} + ${moved}`, updatedAt: new Date(now) })
          .where(eq(gangVaults.gang, to));
    }
    // A guard steered by a real defender: the catch is theirs.
    const human = defenders.find((d) => d.guard === state.caughtBy);
    const caughtBy =
      !escaped && state.caughtBy !== null ? (human?.chog ?? run.guards[state.caughtBy] ?? null) : null;
    if (breakout && escaped)
      await tx
        .update(heistChogs)
        .set({ jailedUntil: new Date(now) })
        .where(and(eq(heistChogs.id, run.prisoner!), gt(heistChogs.jailedUntil, new Date(now))));
    const jailedUntil = escaped ? null : now + JAIL_MS;
    await tx
      .update(heistChogs)
      .set(
        bagged
          ? { lastRunAt: new Date(now) }
          : escaped
            ? {
                stolen: sql`${heistChogs.stolen} + ${moved}`,
                escapes: sql`${heistChogs.escapes} + 1`,
                best: sql`greatest(${heistChogs.best}, ${state.score})`,
                lastRunAt: new Date(now),
              }
            : {
                busts: sql`${heistChogs.busts} + 1`,
                jailedUntil: new Date(jailedUntil!),
                lastRunAt: new Date(now),
              },
      )
      .where(eq(heistChogs.id, run.chogId));
    if (caughtBy !== null && !breakout)
      await tx
        .insert(heistChogs)
        .values({ id: caughtBy, gang: run.target, catches: 1 })
        .onConflictDoUpdate({ target: heistChogs.id, set: { catches: sql`${heistChogs.catches} + 1` } });
    await tx
      .update(heistRuns)
      .set({
        finishedAt: new Date(now),
        result: escaped ? 'escaped' : 'busted',
        carried: state.carried,
        score: state.score,
        moved,
        caughtBy,
        // Defenders' moves are kept after the robber's, so the replay plays them too.
        inputs: defenders.length ? `${text}\n${JSON.stringify(defenders)}` : text,
        ...(bagged ? { getaway: 'running' as const, bagUntil: new Date(now + GETAWAY_MS) } : {}),
      })
      .where(eq(heistRuns.id, run.id));
    await tx
      .execute(
        sql`select pg_notify('city', ${JSON.stringify({ war: run.id, target: run.target, gang: run.gang })})`,
      )
      .catch(() => undefined);
    return {
      result: escaped ? 'escaped' : 'busted',
      carried: state.carried,
      score: state.score,
      moved,
      caughtBy,
      jailedUntil,
      revenge: run.revenge,
      target: run.target,
      ...(bagged
        ? {
            getaway: {
              bag: moved,
              from: run.target as GangId,
              home: run.gang as GangId,
              chog: run.chogId,
              tier: run.tier,
              wanted: await wantedNow(tx as unknown as Db, run.chogId, now),
            },
          }
        : {}),
    };
  });
}

export interface GetawayResult {
  outcome: 'home' | 'caught';
  bag: number;
  caughtBy: number | null;
  jailedUntil: number | null;
}

/**
 * Stage 3 is over: the live server says you carried the bag home (it lands in your gang's vault) or got caught
 * on the way (it goes back, you pay the fine and go to jail; a robbed-gang Chog that tagged you gets the
 * catch). Also used to bank a getaway nobody reported on.
 */
export async function finishGetaway(
  db: Db,
  {
    runId,
    outcome,
    by,
    now,
    track,
  }: { runId: string; outcome: 'home' | 'caught'; by: number | null; now: number; track?: unknown },
): Promise<GetawayResult> {
  const kept =
    track !== undefined && validTrack(track) && track.outcome === outcome ? JSON.stringify(track) : null;
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(heistRuns).where(eq(heistRuns.id, runId)).for('update');
    if (!run || run.getaway !== 'running') throw new HeistRefused('no-run');
    const bag = run.moved ?? 0;
    const pair = [run.gang, run.target].sort();
    const vaults = await tx
      .select()
      .from(gangVaults)
      .where(inArray(gangVaults.gang, pair))
      .orderBy(gangVaults.gang)
      .for('update');
    const robberHas = vaults.find((v) => v.gang === run.gang)?.cash ?? 0;
    const home = outcome === 'home';
    const fine = home ? 0 : Math.min(GETAWAY_FINE, robberHas);
    await tx
      .update(gangVaults)
      .set({ cash: sql`${gangVaults.cash} + ${home ? bag : bag + fine}`, updatedAt: new Date(now) })
      .where(eq(gangVaults.gang, home ? run.gang : run.target));
    if (fine)
      await tx
        .update(gangVaults)
        .set({ cash: sql`${gangVaults.cash} - ${fine}`, updatedAt: new Date(now) })
        .where(eq(gangVaults.gang, run.gang));
    // Caught with a Wanted poster on it: the robbed gang collects the poster's bounty too.
    const bounty = !home && (await wantedNow(tx as unknown as Db, run.chogId, now)) ? POSTER_BOUNTY : 0;
    if (bounty)
      await tx
        .update(gangVaults)
        .set({ cash: sql`${gangVaults.cash} + ${bounty}` })
        .where(eq(gangVaults.gang, run.target));
    const jailedUntil = home ? null : now + JAIL_MS;
    await tx
      .update(heistChogs)
      .set(
        home
          ? {
              stolen: sql`${heistChogs.stolen} + ${bag}`,
              escapes: sql`${heistChogs.escapes} + 1`,
              best: sql`greatest(${heistChogs.best}, ${run.score ?? 0})`,
            }
          : { busts: sql`${heistChogs.busts} + 1`, jailedUntil: new Date(jailedUntil!) },
      )
      .where(eq(heistChogs.id, run.chogId));
    // Only a Chog of the robbed gang can make the catch (the live server checks; this is belt and braces).
    const catcher =
      !home && by !== null && (await heistRecord(tx as unknown as Db, by))?.gang === run.target ? by : null;
    if (catcher !== null)
      await tx
        .update(heistChogs)
        .set({ catches: sql`${heistChogs.catches} + 1` })
        .where(eq(heistChogs.id, catcher));
    await tx
      .update(heistRuns)
      .set({
        getaway: home ? 'home' : 'caught',
        getawayTrack: kept,
        // A run caught on the way home reads as a bust everywhere else (feed, record, replay).
        ...(home ? {} : { result: 'busted' as const, moved: bag + fine, caughtBy: catcher }),
      })
      .where(eq(heistRuns.id, run.id));
    await tx
      .execute(
        sql`select pg_notify('city', ${JSON.stringify({ war: run.id, target: run.target, gang: run.gang })})`,
      )
      .catch(() => undefined);
    return { outcome, bag, caughtBy: catcher, jailedUntil };
  });
}

/** A Wanted poster ($CHOG) is up on this Chog: more police on its getaways, and a bounty on it. */
async function wantedNow(db: Db, chogId: number, now: number): Promise<boolean> {
  const [r] = await db
    .select({ tx: chogBurns.tx })
    .from(chogBurns)
    .where(
      and(eq(chogBurns.kind, 'poster'), eq(chogBurns.chogId, chogId), gt(chogBurns.until, new Date(now))),
    )
    .limit(1);
  return !!r;
}

/** Banks every getaway whose time ran out without a word from the live server. */
export async function expireGetaways(db: Db, now: number): Promise<number> {
  const due = await db
    .select({ id: heistRuns.id })
    .from(heistRuns)
    .where(and(eq(heistRuns.getaway, 'running'), lt(heistRuns.bagUntil, new Date(now))));
  for (const r of due)
    await finishGetaway(db, { runId: r.id, outcome: 'home', by: null, now }).catch(() => undefined);
  return due.length;
}

export interface WarHit {
  id: string;
  chogId: number;
  gang: GangId;
  target: GangId;
  result: 'escaped' | 'busted';
  moved: number;
  caughtBy: number | null;
  revenge: boolean;
  /** Set on a break-out: who they tried to free. */
  prisoner: number | null;
  at: number;
}

export async function recentHits(db: Db, limit = 30, gang?: GangId): Promise<WarHit[]> {
  const rows = await db
    .select()
    .from(heistRuns)
    .where(
      gang
        ? and(
            isNotNull(heistRuns.finishedAt),
            sql`(${heistRuns.gang} = ${gang} or ${heistRuns.target} = ${gang})`,
          )
        : isNotNull(heistRuns.finishedAt),
    )
    .orderBy(desc(heistRuns.finishedAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    chogId: r.chogId,
    gang: r.gang,
    target: r.target,
    result: r.result!,
    moved: r.moved ?? 0,
    caughtBy: r.caughtBy,
    revenge: r.revenge,
    prisoner: r.prisoner,
    at: r.finishedAt!.getTime(),
  }));
}

export interface VaultRow {
  gang: GangId;
  cash: number;
  tier: number;
  /** Set while members have paid for more defence than the cash gives. */
  boughtUntil: number | null;
  vault: string;
  members: number;
  guards: number[];
}

export async function warBoard(db: Db, now = Date.now()): Promise<VaultRow[]> {
  const v = await vaults(db);
  const counts = await db
    .select({ gang: heistChogs.gang, n: sql<number>`count(*)::int` })
    .from(heistChogs)
    .where(isNotNull(heistChogs.gang))
    .groupBy(heistChogs.gang);
  const members = Object.fromEntries(counts.map((c) => [c.gang, c.n]));
  const rows = await Promise.all(
    GANG_IDS.map(async (gang) => ({
      gang,
      cash: v[gang].cash,
      tier: tierNow(v[gang].cash, v[gang], now),
      boughtUntil:
        v[gang].until !== null && v[gang].until! > now && v[gang].level > tierFor(v[gang].cash)
          ? v[gang].until
          : null,
      vault: rushMapFor(gang).id,
      members: members[gang] ?? 0,
      guards: await guardsFor(db, gang, 3),
    })),
  );
  return rows.sort((a, b) => b.cash - a.cash || a.gang.localeCompare(b.gang));
}

/** A Chog's latest heists, and the robbers it caught while guarding. */
export async function chogHits(db: Db, chogId: number, limit = 20): Promise<WarHit[]> {
  const rows = await db
    .select()
    .from(heistRuns)
    .where(
      and(
        isNotNull(heistRuns.finishedAt),
        sql`(${heistRuns.chogId} = ${chogId} or ${heistRuns.caughtBy} = ${chogId})`,
      ),
    )
    .orderBy(desc(heistRuns.finishedAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    chogId: r.chogId,
    gang: r.gang,
    target: r.target,
    result: r.result!,
    moved: r.moved ?? 0,
    caughtBy: r.caughtBy,
    revenge: r.revenge,
    prisoner: r.prisoner,
    at: r.finishedAt!.getTime(),
  }));
}

/** A gang's members, best robbers first. */
export async function gangMembers(db: Db, gang: GangId, limit = 50) {
  return db
    .select()
    .from(heistChogs)
    .where(eq(heistChogs.gang, gang))
    .orderBy(desc(heistChogs.stolen), desc(heistChogs.catches), heistChogs.id)
    .limit(limit);
}

/** Chogs sitting in jail right now, soonest out first. */
export async function jailed(db: Db, now: number, limit = 40) {
  const rows = await db
    .select({ id: heistChogs.id, gang: heistChogs.gang, until: heistChogs.jailedUntil })
    .from(heistChogs)
    .where(gt(heistChogs.jailedUntil, new Date(now)))
    .orderBy(heistChogs.jailedUntil)
    .limit(limit);
  return rows.map((r) => ({ id: r.id, gang: r.gang as GangId, until: r.until!.getTime() }));
}

/**
 * A member pays out of the gang's vault to raise its defence for a day. Any Chog in the gang can do it, so
 * the gang decides together when to lock down (before a revenge hit, say) and when to keep the cash.
 */
export async function defend(
  db: Db,
  { address, chogId, level, now }: { address: string; chogId: number; level: number; now: number },
): Promise<{ gang: GangId; level: number; until: number; cash: number }> {
  if (!(await canControl(db, address, chogId))) throw new HeistRefused('not-yours');
  const me = await heistRecord(db, chogId);
  if (!me?.gang) throw new HeistRefused('no-gang');
  if (me.jailedUntil && me.jailedUntil.getTime() > now) throw new HeistRefused('jailed');
  if (!Number.isInteger(level) || level < 1 || level > 3) throw new HeistRefused('bad-level');
  const gang = me.gang as GangId;
  await ensureVaults(db);
  return db.transaction(async (tx) => {
    const [v] = await tx.select().from(gangVaults).where(eq(gangVaults.gang, gang)).for('update');
    const state = { level: v!.guardLevel, until: v!.guardUntil?.getTime() ?? null };
    if (level <= tierNow(v!.cash, state, now)) throw new HeistRefused('already');
    const price = GUARD_PRICE[level as 1 | 2 | 3];
    if (v!.cash < price) throw new HeistRefused('too-poor');
    const until = now + GUARD_MS;
    await tx
      .update(gangVaults)
      .set({
        cash: v!.cash - price,
        guardLevel: level,
        guardUntil: new Date(until),
        guardBy: chogId,
        updatedAt: new Date(now),
      })
      .where(eq(gangVaults.gang, gang));
    await tx
      .execute(sql`select pg_notify('city', ${JSON.stringify({ defend: gang, level, chog: chogId })})`)
      .catch(() => undefined);
    return { gang, level, until, cash: v!.cash - price };
  });
}

/** A finished run, with everything needed to play it back. */
export async function runForReplay(db: Db, id: string) {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(id)) return null;
  const [r] = await db
    .select()
    .from(heistRuns)
    .where(and(eq(heistRuns.id, id), isNotNull(heistRuns.finishedAt)));
  if (!r || r.inputs === null) return null;
  return {
    id: r.id,
    chogId: r.chogId,
    gang: r.gang as GangId,
    target: r.target as GangId,
    vault: r.vault,
    tier: r.tier,
    powers: r.powers as PowerId[],
    guards: r.guards as number[],
    inputs: r.inputs.split('\n')[0]!,
    defenders: r.inputs.includes('\n') ? (JSON.parse(r.inputs.split('\n')[1]!) as DefenderLog[]) : [],
    result: r.result!,
    moved: r.moved ?? 0,
    revenge: r.revenge,
    prisoner: r.prisoner,
    loud: r.loud,
    haunted: r.haunted,
    getaway: r.getaway,
    getawayTrack: r.getawayTrack ? (JSON.parse(r.getawayTrack) as GetawayTrack) : null,
    caughtBy: r.caughtBy,
    startedAt: r.startedAt.getTime(),
    at: r.finishedAt!.getTime(),
  };
}

/** The jail is guarded by the city's best catchers, topped up with Jailbirds. */
async function jailGuards(db: Db, n: number): Promise<number[]> {
  const best = await db
    .select({ id: heistChogs.id })
    .from(heistChogs)
    .where(gt(heistChogs.catches, 0))
    .orderBy(desc(heistChogs.catches), heistChogs.id)
    .limit(n);
  const out = best.map((b) => b.id);
  return [...out, ...pickFaces('jailbirds', n - out.length, out)];
}

/** Starts a break-out: sneak into the jail and free a gang-mate. Each Chog gets one try a day. */
export async function startBreakout(
  db: Db,
  { address, chogId, prisoner, now }: { address: string; chogId: number; prisoner: number; now: number },
): Promise<StartedRun & { prisoner: number }> {
  if (!(await canControl(db, address, chogId))) throw new HeistRefused('not-yours');
  const me = await heistRecord(db, chogId);
  if (!me?.gang) throw new HeistRefused('no-gang');
  if (me.jailedUntil && me.jailedUntil.getTime() > now) throw new HeistRefused('jailed');
  const them = await heistRecord(db, prisoner);
  if (!them || them.gang !== me.gang || !them.jailedUntil || them.jailedUntil.getTime() <= now)
    throw new HeistRefused('not-in-jail');
  const [tried] = await db
    .select({ id: heistRuns.id })
    .from(heistRuns)
    .where(and(eq(heistRuns.chogId, chogId), eq(heistRuns.day, dayOf(now)), isNotNull(heistRuns.prisoner)))
    .limit(1);
  if (tried) throw new HeistRefused('done-today');
  const run = {
    id: randomBytes(12).toString('base64url'),
    vault: RUSH_JAIL_ID,
    tier: JAIL_TIER,
    target: me.gang as GangId,
    revenge: false,
    haunted: false,
    powers: powersFor(chogInfo(chogId).skills),
    guards: await jailGuards(db, rushRules(JAIL_TIER, true).guards),
    prisoner,
  };
  await db.insert(heistRuns).values({
    id: run.id,
    chogId,
    player: address.toLowerCase(),
    gang: me.gang,
    target: run.target,
    day: dayOf(now),
    vault: run.vault,
    tier: run.tier,
    revenge: false,
    powers: run.powers,
    guards: run.guards,
    prisoner,
    lock: '',
    startedAt: new Date(now),
  });
  await db
    .execute(
      sql`select pg_notify('city', ${JSON.stringify({ breakout: prisoner, gang: me.gang, chog: chogId })})`,
    )
    .catch(() => undefined);
  return run;
}

/**
 * Can this Chog jump into a raid on its own gang's vault as a defender? The raid must still be running, and
 * the Chog must be yours, in the gang being robbed, and not in jail.
 */
export async function joinRaid(
  db: Db,
  { address, chogId, runId, now }: { address: string; chogId: number; runId: string; now: number },
): Promise<{ run: string; target: GangId }> {
  if (!(await canControl(db, address, chogId))) throw new HeistRefused('not-yours');
  const [run] = await db.select().from(heistRuns).where(eq(heistRuns.id, runId));
  if (!run || run.finishedAt || now - run.startedAt.getTime() > RUN_MAX_MS) throw new HeistRefused('no-run');
  if (run.prisoner !== null || run.lock === null) throw new HeistRefused('no-run');
  if (run.chogId === chogId) throw new HeistRefused('own-gang');
  const me = await heistRecord(db, chogId);
  if (me?.gang !== run.target) throw new HeistRefused('not-your-gang');
  if (me.jailedUntil && me.jailedUntil.getTime() > now) throw new HeistRefused('jailed');
  // From now on only the live server may finish this run: the robber's own browser can't leave the
  // defenders out of it.
  await db
    .update(heistRuns)
    .set({ inputs: LIVE })
    .where(and(eq(heistRuns.id, run.id), isNull(heistRuns.finishedAt)));
  return { run: run.id, target: run.target as GangId };
}
