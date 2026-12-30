import type { DevtoolsFlag, FeatureflipDevtools, FlagChanges, FlagReadType, FlagValue } from '../types';

/** The reason an overridden flag carries, so nothing downstream mistakes it for a real evaluation. */
export const OVERRIDE_REASON = 'override';

/** What the devtools need from the core that owns them. */
export interface DevtoolsHost {
  id: string;
  snapshot: ReadonlyMap<string, FlagValue>;
  /** Flags read before the devtools were created, as far as the core knows. */
  priorReads: Iterable<string>;
  emitChange(changes: FlagChanges): void;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Local overrides and flag inspection for one core, behind
 * `FeatureflipClient.devtools()`. Created on first use, so a page that never
 * asks for it pays one null check per read.
 *
 * Overrides live here and never in the core's snapshot: the snapshot is what
 * gets persisted to localStorage and compared against server updates.
 *
 * @internal
 */
export class Devtools implements FeatureflipDevtools {
  readonly id: string;
  private overrides = new Map<string, FlagValue>();
  /** Flag key → the typed accessor it was last read with; undefined when not known. */
  private readonly reads = new Map<string, FlagReadType | undefined>();
  private readonly listeners = new Set<() => void>();
  private notifyQueued = false;
  private isClosed = false;

  constructor(private readonly host: DevtoolsHost) {
    this.id = host.id;
    for (const key of host.priorReads) this.reads.set(key, undefined);
  }

  /** What `devtools()` returns for a closed handle whose core may still be live. */
  static inert(id: string): FeatureflipDevtools {
    const devtools = new Devtools({ id, snapshot: new Map(), priorReads: [], emitChange: () => {} });
    devtools.isClosed = true;
    return devtools;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  flags(): DevtoolsFlag[] {
    if (this.isClosed) return [];
    const keys = new Set([...this.host.snapshot.keys(), ...this.reads.keys(), ...this.overrides.keys()]);
    return [...keys].map((key) => {
      const flag: DevtoolsFlag = { key, server: this.host.snapshot.get(key), read: this.reads.has(key) };
      const override = this.overrides.get(key);
      if (override !== undefined) flag.override = { value: override.value };
      const readAs = this.reads.get(key);
      if (readAs !== undefined) flag.readAs = readAs;
      return flag;
    });
  }

  setOverrides(overrides: Record<string, unknown>): void {
    if (this.isClosed) return;
    const previous = this.overrides;
    const next = new Map<string, FlagValue>();
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) next.set(key, { value, variation: '', reason: OVERRIDE_REASON });
    }
    this.overrides = next;

    const changes: FlagChanges = {};
    for (const key of new Set([...previous.keys(), ...next.keys()])) {
      const server = this.host.snapshot.get(key);
      const oldValue = (previous.get(key) ?? server)?.value;
      const newValue = (next.get(key) ?? server)?.value;
      if (!sameValue(oldValue, newValue)) changes[key] = { oldValue, newValue };
    }
    if (Object.keys(changes).length > 0) this.host.emitChange(changes);
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The override being served for `key`, if any. */
  override(key: string): FlagValue | undefined {
    return this.overrides.get(key);
  }

  noteRead(key: string, readAs: FlagReadType | undefined): void {
    const isNews = !this.reads.has(key) || (readAs !== undefined && this.reads.get(key) === undefined);
    if (isNews || readAs !== undefined) this.reads.set(key, readAs);
    if (isNews) this.notify();
  }

  /**
   * Tell subscribers something changed. Deferred to a microtask, which also
   * folds a burst into one call: reads happen while React renders, where a
   * subscriber must not run synchronously.
   */
  notify(): void {
    if (this.notifyQueued || this.listeners.size === 0) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const listener of [...this.listeners]) {
        try {
          listener();
        } catch {
          // A subscriber's failure must not reach the page or the other subscribers.
        }
      }
    });
  }

  /** The core shut down: serve nothing from here on, and let subscribers see that. */
  close(): void {
    this.isClosed = true;
    this.overrides = new Map();
    this.notify();
  }
}
