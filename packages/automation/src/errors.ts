/** Thrown by a handler for failures that retrying cannot fix; the job goes straight to the dead letter list. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

/** Thrown by ctl.wait(); the runner parks the job. Handlers must not swallow it (the runner parks the job anyway). */
export class WaitRequest extends Error {
  readonly on: string;
  constructor(on: string) {
    super(`waiting on ${on}`);
    this.name = "WaitRequest";
    this.on = on;
  }
}
