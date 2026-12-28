export interface Snapshot<T> {
  readonly version: number;
  readonly value: T;
}

export class SnapshotCache<T> {
  private readonly entries = new Map<string, { version: number; snapshot: Promise<Snapshot<T>> }>();

  constructor(private readonly limit = 50) {}

  async get(key: string, version: number, build: () => Promise<Snapshot<T>>): Promise<T> {
    let entry = this.entries.get(key);
    if (!entry || entry.version < version) entry = this.start(key, version, build);
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    return (await entry.snapshot).value;
  }

  private start(key: string, version: number, build: () => Promise<Snapshot<T>>) {
    const entry = { version, snapshot: build() };
    entry.snapshot.then(
      (built) => {
        entry.version = built.version;
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry;
  }
}
