/**
 * Runs one lint at a time. A request made during a lint is not dropped: the
 * notebook may have changed after that lint read it, so one more follows.
 */
export function createLintQueue(
  lint: (onlyIfChanged: boolean) => Promise<void>
): (onlyIfChanged?: boolean) => Promise<void> {
  let running = false;
  let waiting: { onlyIfChanged: boolean } | null = null;

  return async function request(onlyIfChanged = false) {
    if (running) {
      // A full lint that is already waiting stays a full lint.
      waiting = {
        onlyIfChanged: onlyIfChanged && (waiting?.onlyIfChanged ?? true),
      };
      return;
    }
    running = true;
    try {
      await lint(onlyIfChanged);
    } finally {
      running = false;
      const next = waiting;
      waiting = null;
      if (next) void request(next.onlyIfChanged);
    }
  };
}

/** Identifies the notebook's content, ignoring what is currently rendered. */
export function fingerprint(
  cells: Array<{ uuid?: string | null; code: string }>
): string {
  return JSON.stringify(cells.map(({ uuid, code }) => [uuid ?? null, code]));
}
