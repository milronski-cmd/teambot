/** Electron's powerSaveBlocker, reduced to what the shell uses. */
export interface PowerSaveBlockerLike {
  /** powerSaveBlocker.start("prevent-app-suspension"): the system may turn the screen off but does not sleep. */
  start(): number;
  stop(id: number): void;
}

export interface KeepAwakeDeps {
  blocker: PowerSaveBlockerLike;
  /** The user's choice (tray checkbox); read on every update. */
  enabled: () => boolean;
  /** Stays on this long after the last busy moment, so a pause between two tasks does not let the PC sleep. */
  graceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface KeepAwake {
  /** busy: an agent is working or has the PC. */
  update(busy: boolean): void;
  active(): boolean;
  dispose(): void;
}

/** Keeps the PC from sleeping while agents work, and only then: an idle TeamBot never holds the PC awake. */
export function createKeepAwake(deps: KeepAwakeDeps): KeepAwake {
  const graceMs = deps.graceMs ?? 60_000;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let id: number | undefined;
  let release: unknown;

  const cancelRelease = () => {
    if (release !== undefined) clearTimer(release);
    release = undefined;
  };
  const off = () => {
    cancelRelease();
    if (id === undefined) return;
    try {
      deps.blocker.stop(id);
    } catch {
      // the blocker is gone with the app
    }
    id = undefined;
  };

  return {
    update(busy) {
      if (!deps.enabled()) return off();
      if (busy) {
        cancelRelease();
        if (id === undefined) {
          try {
            id = deps.blocker.start();
          } catch {
            id = undefined;
          }
        }
        return;
      }
      if (id !== undefined && release === undefined) release = setTimer(off, graceMs);
    },
    active: () => id !== undefined,
    dispose: off,
  };
}
