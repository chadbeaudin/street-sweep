export class MinHeap<T> {
    private heap: { k: number; v: T }[] = [];
    size(): number { return this.heap.length; }
    push(value: T, key: number): void {
        const h = this.heap;
        h.push({ k: key, v: value });
        let i = h.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (h[p].k <= h[i].k) break;
            [h[p], h[i]] = [h[i], h[p]];
            i = p;
        }
    }
    pop(): T | undefined {
        const h = this.heap;
        if (h.length === 0) return undefined;
        const top = h[0].v;
        const last = h.pop()!;
        if (h.length > 0) {
            h[0] = last;
            let i = 0;
            const n = h.length;
            while (true) {
                const l = 2 * i + 1, r = 2 * i + 2;
                let s = i;
                if (l < n && h[l].k < h[s].k) s = l;
                if (r < n && h[r].k < h[s].k) s = r;
                if (s === i) break;
                [h[i], h[s]] = [h[s], h[i]];
                i = s;
            }
        }
        return top;
    }
}
