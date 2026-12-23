/** What the functions under test do. It imports nothing: modules that stand in for others load it. */
/** What a run did outside its own code, in order, and what it got back. */
export type Event = ({ sql: string; values: unknown[] } | { ctl: 'begin' | 'commit' | 'rollback' } | { call: string; args: unknown[] }) & { ok?: unknown; error?: unknown };
export const recording: { events: Event[] | null } = { events: null };
export function noted<T>(call: string, args: unknown[], run: () => T): T {
  const event: Event = { call, args }; recording.events?.push(event);
  try { const ok = run(); event.ok = ok; return ok; } catch (error) { event.error = error; throw error; }
}
