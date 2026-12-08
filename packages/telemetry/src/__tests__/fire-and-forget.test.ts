import { describe, expect, it } from 'bun:test';

import { createBoundedDispatcher } from '../fire-and-forget';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

describe('createBoundedDispatcher', () => {
  it('never exceeds maxInFlight concurrent executions', async () => {
    const dispatcher = createBoundedDispatcher({
      name: 'test-dispatcher',
      maxInFlight: 2
    });
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let maxObserved = 0;

    for (const [index, gate] of gates.entries()) {
      dispatcher.dispatch('job', async () => {
        maxObserved = Math.max(maxObserved, dispatcher.stats().inFlight);
        await gate.promise;
        return index;
      });
    }

    expect(dispatcher.stats().inFlight).toBe(2);
    expect(maxObserved).toBe(2);

    for (const gate of gates) {
      gate.resolve();
    }

    await Promise.all(gates.map((gate) => gate.promise));
  });

  it('counts the excess as dropped and reports it through onDrop', async () => {
    const droppedLabels: string[] = [];
    const dispatcher = createBoundedDispatcher({
      name: 'test-dispatcher',
      maxInFlight: 2,
      onDrop: (label) => droppedLabels.push(label)
    });
    const gate = deferred();

    for (let index = 0; index < 5; index++) {
      dispatcher.dispatch('job', () => gate.promise);
    }

    expect(dispatcher.stats()).toEqual({ inFlight: 2, dropped: 3 });
    expect(droppedLabels).toEqual(['job', 'job', 'job']);

    gate.resolve();
    await gate.promise;
  });

  it('releases capacity when a task rejects', async () => {
    const gate = deferred();
    const dispatcher = createBoundedDispatcher({
      name: 'test-dispatcher',
      maxInFlight: 1
    });

    dispatcher.dispatch('failing', () => gate.promise);
    expect(dispatcher.stats().inFlight).toBe(1);

    dispatcher.dispatch('rejected', () => Promise.reject(new Error('boom')));
    expect(dispatcher.stats().dropped).toBe(1);

    gate.reject(new Error('gate failed'));
    await gate.promise.catch(() => undefined);
    await Bun.sleep(0);

    expect(dispatcher.stats().inFlight).toBe(0);

    dispatcher.dispatch('after-failure', () => Promise.resolve());
    expect(dispatcher.stats().inFlight).toBe(1);
  });

  it('runs tasks that fit under the limit', async () => {
    const completed: number[] = [];
    const dispatcher = createBoundedDispatcher({
      name: 'test-dispatcher',
      maxInFlight: 4
    });

    dispatcher.dispatch('one', async () => {
      completed.push(1);
    });
    dispatcher.dispatch('two', async () => {
      completed.push(2);
    });

    await Bun.sleep(0);

    expect(completed.sort()).toEqual([1, 2]);
    expect(dispatcher.stats()).toEqual({ inFlight: 0, dropped: 0 });
  });
});
