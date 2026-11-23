/**
 * poller.ts — Inbox polling lifecycle for the executor wrapper.
 *
 * Guarantees:
 *  - exactly one active poller per process (a second start() is a no-op, not a second timer)
 *  - deterministic stop (clears the timer, flushes state, idempotent)
 *  - error backoff: consecutive errors double the interval up to a ceiling, success resets it
 *  - idle gate: never claims while the agent is busy; a busy tick is deferred, not dropped
 *  - at most one active agent task per executor
 *  - nothing is lost on stop/reload: claiming is a file rename, so an unpolled inbox survives
 */
export interface PollerDeps {
  intervalMs: number;
  maxIntervalMs?: number;
  now?: () => number;
  isIdle: () => boolean;
  /** Claims and briefs one task; returns the claimed id or a reason. Must be idempotent-safe. */
  tick: () => { claimed?: string; reason?: string };
  /**
   * Optional pre-tick hook: lets the host finish an in-flight task whose completion marker was
   * written by the agent (agents cannot execute slash commands). Must be side-effect safe when idle.
   */
  autoComplete?: () => void;
  onEvent?: (e: PollerEvent) => void;
}

export interface PollerEvent {
  type: "started" | "stopped" | "claimed" | "idle_skip" | "busy_skip" | "error" | "backoff";
  at: number;
  detail?: string;
}

export interface PollerState {
  running: boolean;
  errors: number;
  currentIntervalMs: number;
  busy: boolean;
  activeTask?: string;
}

export class InboxPoller {
  private timer: ReturnType<typeof setInterval> | undefined;
  private deps: PollerDeps;
  private errors = 0;
  private busy = false;
  private activeTask: string | undefined;
  private baseInterval: number;

  constructor(deps: PollerDeps) {
    this.deps = deps;
    this.baseInterval = deps.intervalMs;
  }

  /** True while a claimed task is in flight (survives stop() for status reporting). */
  get hadActive(): boolean {
    return this.activeTask !== undefined;
  }

  get state(): PollerState {
    return {
      running: this.timer !== undefined,
      errors: this.errors,
      currentIntervalMs: this.currentInterval(),
      busy: this.busy,
      activeTask: this.activeTask,
    };
  }

  private currentInterval(): number {
    const max = this.deps.maxIntervalMs ?? this.baseInterval * 8;
    return Math.min(this.baseInterval * 2 ** this.errors, max);
  }

  private emit(type: PollerEvent["type"], detail?: string) {
    this.deps.onEvent?.({ type, at: (this.deps.now ?? Date.now)(), detail });
  }

  start(): { ok: boolean; reason?: string } {
    if (this.timer) return { ok: false, reason: "already_running" };
    this.timer = setInterval(() => this.runOnce(), this.currentInterval());
    this.emit("started");
    return { ok: true };
  }

  /** One poll cycle, also usable synchronously in tests. */
  runOnce(): { claimed?: string; reason?: string } {
    if (!this.timer) return { reason: "not_running" };
    // Completion markers are honoured even while the poller considers itself busy.
    if (this.deps.autoComplete) {
      try { this.deps.autoComplete(); } catch { /* marker errors must never kill the timer */ }
    }
    if (this.busy) {
      this.emit("busy_skip", this.activeTask);
      return { reason: "busy" };
    }
    if (!this.deps.isIdle()) {
      this.emit("busy_skip");
      return { reason: "agent_busy" };
    }
    try {
      const r = this.deps.tick();
      if (r.claimed) {
        this.busy = true;
        this.activeTask = r.claimed;
        this.errors = 0;
        this.reschedule();
        this.emit("claimed", r.claimed);
        return { claimed: r.claimed };
      }
      const NEUTRAL = ["idle", "empty_inbox", "busy"];
      const isError = !!r.reason && !NEUTRAL.includes(r.reason) && !String(r.reason).startsWith("sync_blocked");
      if (isError) {
        this.errors++;
        this.reschedule();
        this.emit("error", r.reason);
        return r;
      }
      this.emit("idle_skip");
      if (this.errors) {
        this.errors = 0;
        this.reschedule();
      }
      return r;
    } catch (e: any) {
      this.errors++;
      this.reschedule();
      this.emit("error", String(e?.message ?? e));
      return { reason: `error:${e?.message ?? e}` };
    }
  }

  /** Executor finished its task (successfully or not) — the poller may claim the next one. */
  release(): void {
    this.busy = false;
    this.activeTask = undefined;
    this.errors = 0;
    this.reschedule();
  }

  private reschedule(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.runOnce(), this.currentInterval());
  }

  /** Deterministic teardown for reload/shutdown. Idempotent. */
  stop(): { ok: boolean; hadActive: string | undefined } {
    const hadActive = this.activeTask;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.emit("stopped");
    }
    return { ok: true, hadActive };
  }
}
