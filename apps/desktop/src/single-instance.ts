// Adapted from OpenMausBot electron/single-instance.mjs (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)

export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean;
  on(event: "second-instance", listener: (event: unknown, argv: string[]) => void): unknown;
  quit(): void;
}

/**
 * One shell per user: a second launch (Start menu, login item, installer "run after finish") hands over to the
 * first one, which shows its window unless the second launch was the hidden login start.
 */
export function claimSingleInstance(deps: { app: SingleInstanceApp; onSecondInstance: (argv: string[]) => void }): boolean {
  if (!deps.app.requestSingleInstanceLock()) {
    deps.app.quit();
    return false;
  }
  deps.app.on("second-instance", (_event, argv) => deps.onSecondInstance(argv));
  return true;
}
