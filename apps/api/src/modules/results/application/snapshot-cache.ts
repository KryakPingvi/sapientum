export type SnapshotBuild<T> = (versionRead: (version: number) => void) => Promise<T>;

class SnapshotEntry<T> {
  readonly value: Promise<T>;
  versionKnown: Promise<void> | null;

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
    this.value.catch(() => {
      forget(this);
      release();
    });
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
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    return entry.value;
  }
}
