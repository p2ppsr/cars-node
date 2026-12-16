import type { ServerResponse } from 'node:http';

type Release = () => void;

/**
 * One Buildah writer per replica, including validation and image cleanup.
 * Each waiter retains an extracted workspace on the shared scratch volume,
 * so absorb short bursts only. A long-running build still applies backpressure.
 */
export class BuildQueue {
  private busy = false;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly maxWaiting = 2, private readonly waitMs = 45_000) {}

  get active(): boolean { return this.busy; }
  get depth(): number { return this.waiting.size; }

  async acquire(response: ServerResponse): Promise<Release | undefined> {
    if (response.destroyed) return;
    if (!this.busy) {
      // Claim synchronously, before even the first filesystem await.
      this.busy = true;
    } else {
      if (this.depth >= this.maxWaiting) return;
      const admitted = await new Promise<boolean>(resolve => {
        const finish = (granted: boolean) => {
          clearTimeout(timeout);
          this.waiting.delete(grant);
          response.off('close', cancel);
          resolve(granted);
        };
        const cancel = () => finish(false);
        const grant = () => finish(true);
        const timeout = setTimeout(cancel, this.waitMs);
        response.once('close', cancel);
        this.waiting.add(grant);
      });
      if (!admitted) return;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Transfer the slot in insertion order without advertising an idle gap.
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.busy = false;
    };
  }
}
