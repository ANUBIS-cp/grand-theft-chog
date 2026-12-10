import { GANG_IDS } from '@chog-city/data';
import { HeistRefused, claimTruck, truckRobbed } from '@chog-city/server';
import { checkInternal } from '@chog-city/server/ticket';
import { z } from 'zod';
import { db } from '@/server/db';
import { error, json } from '@/server/http';

export const dynamic = 'force-dynamic';

const Body = z.object({
  slot: z.number().int().min(0),
  chog: z.number().int().min(1).max(1969),
  trip: z.number().int().min(1).max(12),
  gang: z.enum(GANG_IDS as unknown as [string, ...string[]]),
  bags: z.number().int().min(1).max(12),
  at: z.number(),
});

/** Whether truck number `slot` was robbed already (the live server asks before sending a truck round). */
export async function GET(req: Request) {
  const slot = Number(new URL(req.url).searchParams.get('slot'));
  if (!Number.isInteger(slot) || slot < 0) return error('bad-request');
  return json({ ok: true, robbed: await truckRobbed(await db(), slot) });
}

/** The live server reports bags a Chog carried home off the cash truck (signed): $125 each to its gang. */
export async function POST(req: Request) {
  const text = await req.text();
  if (!checkInternal(text, req.headers.get('x-city-mac'))) return error('forbidden', 403);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return error('bad-request');
  }
  const body = Body.safeParse(raw);
  if (!body.success) return error('bad-request');
  try {
    const r = await claimTruck(await db(), {
      ...body.data,
      gang: body.data.gang as (typeof GANG_IDS)[number],
      now: Date.now(),
    });
    return json({ ok: true, ...r });
  } catch (e) {
    if (e instanceof HeistRefused) return error(e.code, 409);
    throw e;
  }
}
