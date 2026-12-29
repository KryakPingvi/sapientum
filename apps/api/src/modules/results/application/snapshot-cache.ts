export type SnapshotBuild<T> = (versionRead: (version: number) => void) => Promise<T>;

class SnapshotEntry<T> {
  readonly value: Promise<T>;
  versionKnown: Promise<void> | null;
  ready = false;

  constructor(
    public version: number,
    build: SnapshotBuild<T>,
    forget: (entry: SnapshotEntry<T>) => void,
  ) {
    let release!: () => void;
    this.versionKnown = new Promise((resolve) => {
      release = resolve;
    });
    this.value = build((read) => {
      this.version = read;
      this.versionKnown = null;
      release();
    });
    this.value.then(
      () => (this.ready = true),
      () => {
        forget(this);
        release();
      },
    );
  }
}

export class SnapshotCache<T> {
  private readonly entries = new Map<string, SnapshotEntry<T>>();

  constructor(private readonly limit = 50) {}

  async get(key: string, version: number, build: SnapshotBuild<T>): Promise<T> {
    let entry = this.entries.get(key);
    while (entry?.versionKnown && entry.version < version) {
      await entry.versionKnown;
      entry = this.entries.get(key);
    }
    if (!entry || entry.version < version) {
      entry = new SnapshotEntry(version, build, (failed) => {
        if (this.entries.get(key) === failed) this.entries.delete(key);
      });
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    const result = await entry.value;
    this.evict();
    return result;
  }

  private evict(): void {
    for (const [key, { ready }] of this.entries) {
      if (this.entries.size <= this.limit) return;
      if (ready) this.entries.delete(key);
    }
  }
}
