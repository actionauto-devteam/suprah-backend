export class OverlapLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OverlapLockError';
  }
}

export interface OverlapLock {
  acquire(owner: string): Promise<boolean>;
  release(owner: string): Promise<void>;
  isHeld(): boolean;
}

export function createMemoryOverlapLock(): OverlapLock {
  let holder: string | null = null;
  return {
    async acquire(owner: string) {
      if (holder) return false;
      holder = owner;
      return true;
    },
    async release(owner: string) {
      if (holder === owner) holder = null;
    },
    isHeld() {
      return holder != null;
    },
  };
}

export const processOverlapLock = createMemoryOverlapLock();

export async function withOverlapLock<T>(
  lock: OverlapLock,
  owner: string,
  work: () => Promise<T>,
): Promise<T> {
  const acquired = await lock.acquire(owner);
  if (!acquired) throw new OverlapLockError('A DealersCloud closed-deals sync run is already in progress.');
  try {
    return await work();
  } finally {
    await lock.release(owner);
  }
}
