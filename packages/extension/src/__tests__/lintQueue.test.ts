import { createLintQueue, fingerprint } from '../content/lintQueue';

/** A lint that finishes only when told to. */
function setup() {
  const runs: boolean[] = [];
  const finish: Array<() => void> = [];
  const request = createLintQueue((onlyIfChanged) => {
    runs.push(onlyIfChanged);
    return new Promise<void>((resolve) => {
      finish.push(resolve);
    });
  });
  const settle = async () => {
    finish.shift()!();
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
  };
  return { runs, request, settle };
}

describe('createLintQueue', () => {
  it('runs again when a lint was asked for during another one', async () => {
    const { runs, request, settle } = setup();
    request();
    request();
    request();
    expect(runs).toHaveLength(1);
    await settle();
    expect(runs).toHaveLength(2);
    await settle();
    expect(runs).toHaveLength(2);
  });

  it('does not let a cheap check replace a full lint that is waiting', async () => {
    const { runs, request, settle } = setup();
    request();
    request(false);
    request(true);
    await settle();
    expect(runs).toEqual([false, false]);
  });

  it('keeps working after a lint fails', async () => {
    let calls = 0;
    const request = createLintQueue(async () => {
      calls += 1;
      throw new Error('engine failed');
    });
    await request().catch(() => {});
    await request().catch(() => {});
    expect(calls).toBe(2);
  });
});

describe('fingerprint', () => {
  const cell = { cellIndex: 0, uuid: 'a', code: 'x = 1' };

  it('is the same for the same notebook, whatever is on screen', () => {
    const element = document.createElement('div');
    expect(fingerprint([{ ...cell, element }])).toBe(fingerprint([cell]));
  });

  it('changes when a cell is edited, moved or pasted', () => {
    const other = { cellIndex: 1, uuid: 'b', code: 'x = 1' };
    const before = fingerprint([cell, other]);
    expect(fingerprint([cell])).not.toBe(before);
    expect(fingerprint([other, cell])).not.toBe(before);
    expect(fingerprint([{ ...cell, code: 'x = 2' }, other])).not.toBe(before);
  });
});
