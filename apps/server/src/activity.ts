/** Turns the connect and disconnect log into "who was online when". */
export interface OnlineSpan {
  userId: string;
  from: number;
  to: number;
}

/**
 * Overlapping windows of one person count as one stretch. A server that died
 * wrote no disconnects, so a start ends every open stretch at the last thing the
 * previous run logged: the latest moment anyone is known to have been here.
 */
export function onlineSpans(
  events: { at: number; action: string; user_id: string | null }[],
  since: number,
  now: number,
): OnlineSpan[] {
  const open = new Map<string, { from: number; windows: number }>();
  const spans: OnlineSpan[] = [];
  const close = (userId: string, to: number) => {
    spans.push({ userId, from: open.get(userId)!.from, to });
    open.delete(userId);
  };
  let previousAt = 0;
  for (const e of events) {
    if (e.action === 'server.start') for (const userId of [...open.keys()]) close(userId, previousAt);
    previousAt = e.at;
    if (!e.user_id) continue;
    const here = open.get(e.user_id);
    if (e.action === 'user.connect') {
      if (here) here.windows++;
      else open.set(e.user_id, { from: e.at, windows: 1 });
    } else if (e.action === 'user.disconnect' && here && --here.windows === 0) close(e.user_id, e.at);
  }
  for (const userId of [...open.keys()]) close(userId, now);
  return spans.filter((s) => s.to > since).map((s) => ({ ...s, from: Math.max(s.from, since) }));
}
