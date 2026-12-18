// How many sign-ins through a workspace's single sign-on each address has had refused lately. Anyone may run a provider of their own,
// which vouches for whatever address they like, and each callback that comes back from it asks the workspace list who holds that
// address: what is refused ("There is no account for you in this workspace") says something about the address. The password sign-in's
// attempts are counted per address in middleware.ts, which counts what it can see before a handler answers (POSTs); the callback is a
// GET whose outcome only the handler knows, so the refusals are counted here, the same number in the same time (WEBX_AUTH_RATE_MAX in
// 10 minutes, ten unless set). In memory, as middleware.ts's own count is: one process, one list.
//
// A callback takes its place in the count BEFORE it asks anything (reserveRefusal) and gives it back when what it asked turns out not to
// be a refusal: many callbacks that arrive at the same moment each see the others, where a count made after the answers would let every
// one of them through (they all ask before any of them has been refused).

const WINDOW_MS = 10 * 60 * 1000;
const MAX = Math.max(1, Math.floor(Number(process.env.WEBX_AUTH_RATE_MAX)) || 10);

const refused = new Map<string, number[]>();

function recent(key: string, now: number): number[] {
  const all = (refused.get(key) ?? []).filter((at) => at > now - WINDOW_MS);
  if (all.length) refused.set(key, all);
  else refused.delete(key);
  return all;
}

function forgetTheLongGone(now: number): void {
  // addresses that stopped asking long ago are forgotten, so the list cannot grow without end
  if (refused.size > 20000) {
    for (const [key, times] of refused) if (!times.length || times[times.length - 1] <= now - WINDOW_MS) refused.delete(key);
  }
}

/** Whether this address has had as many sign-ins refused, lately, as one gets. */
export function tooManyRefusals(from: string, now = Date.now()): boolean {
  return recent(from, now).length >= MAX;
}

/** Counts one refusal against this address. */
export function noteRefusal(from: string, now = Date.now()): void {
  const all = recent(from, now);
  all.push(now);
  refused.set(from, all);
  forgetTheLongGone(now);
}

/** Takes one of this address's places, counted at once (nothing is awaited between the question and the count), or null when it has none
 * left. `giveBack()` returns the place when the sign-in was not refused; a place that is not given back stays a refusal for the window.
 * The place is the moment it was taken, so it leaves the count at the moment a refusal made then would. */
export function reserveRefusal(from: string, now = Date.now()): { giveBack: () => void } | null {
  const all = recent(from, now);
  if (all.length >= MAX) return null;
  all.push(now);
  refused.set(from, all);
  forgetTheLongGone(now);
  let given = false;
  return {
    giveBack() {
      if (given) return;
      given = true;
      const list = refused.get(from);
      const at = list ? list.indexOf(now) : -1;
      if (list && at >= 0) {
        list.splice(at, 1);
        if (!list.length) refused.delete(from);
      }
    },
  };
}

/** For tests: starts the count over. */
export function forgetRefusals(): void {
  refused.clear();
}
