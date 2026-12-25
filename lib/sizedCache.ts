// A Map that evicts its oldest-inserted entries to stay under both an entry
// count and a total size, for values whose sizes differ by orders of magnitude.
// The newest entry always stays, even when it alone is over the size limit.
export class SizedCache<V> {
    private readonly entries = new Map<string, { value: V; size: number }>();
    private total = 0;

    constructor(private readonly maxEntries: number, private readonly maxSize: number) {}

    get(key: string): V | undefined {
        return this.entries.get(key)?.value;
    }

    set(key: string, value: V, size: number): void {
        this.delete(key);
        this.entries.set(key, { value, size });
        this.total += size;
        while (this.entries.size > 1 && (this.entries.size > this.maxEntries || this.total > this.maxSize)) this.evictOldest();
    }

    // Evicts now, so the room is free while something of this size is being built.
    makeRoom(size: number): void {
        while (this.entries.size > 0 && this.total + size > this.maxSize) this.evictOldest();
    }

    // Moves an entry to the back of the eviction order.
    touch(key: string): void {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        this.entries.set(key, entry);
    }

    delete(key: string): void {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        this.total -= entry.size;
    }

    clear(): void {
        this.entries.clear();
        this.total = 0;
    }

    get count(): number { return this.entries.size; }
    get size(): number { return this.total; }

    *[Symbol.iterator](): IterableIterator<[string, V]> {
        for (const [key, entry] of this.entries) yield [key, entry.value];
    }

    private evictOldest(): void {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.delete(oldest);
    }
}
