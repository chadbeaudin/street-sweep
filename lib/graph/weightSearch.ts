type NodeId = string | number;

interface StreetNetwork {
    getNode(id: NodeId): { links?: Iterable<{ fromId: NodeId; toId: NodeId; data: { weight: number; isRidden?: boolean } }> | null } | undefined;
}

// Shortest-path weights over the street graph. Each node gets a number and its
// links go into flat arrays the first time a search reaches it, so repeated
// searches over an area avoid string-keyed lookups without paying to index the
// whole map first (#306). The graph must not change between searches.
export class WeightSearch {
    private readonly ids: string[] = [];
    private readonly indexOf = new Map<string, number>();
    // Links leaving node i are at firstLink[i] up to endLink[i], or firstLink[i] is -1 until i is reached.
    private readonly firstLink: number[] = [];
    private readonly endLink: number[] = [];
    private readonly linkTo: number[] = [];
    private readonly linkWeight: number[] = [];
    private readonly linkRidden: boolean[] = [];
    private readonly dist: number[] = [];
    private readonly heapKeys: number[] = [];
    private readonly heapNodes: number[] = [];

    constructor(private readonly network: StreetNetwork) {}

    weightsFrom(fromId: string, targetIds: Set<string>, riddenPenalty: number): Map<string, number> {
        const results = new Map<string, number>();
        const from = this.indexFor(fromId);
        const targets = new Set<number>();
        for (const id of targetIds) targets.add(this.indexFor(id));
        targets.delete(from);

        const { dist, firstLink, endLink, linkTo, linkWeight, linkRidden } = this;
        dist.fill(Infinity);
        dist[from] = 0;
        this.heapKeys.length = 0;
        this.heapNodes.length = 0;
        this.push(from, 0);

        while (targets.size > 0 && this.heapNodes.length > 0) {
            const distU = this.heapKeys[0];
            const u = this.pop();
            if (dist[u] < distU) continue;
            if (targets.delete(u)) results.set(this.ids[u], distU);
            if (firstLink[u] < 0) this.loadLinks(u);
            for (let link = firstLink[u]; link < endLink[u]; link++) {
                const alt = distU + linkWeight[link] * (linkRidden[link] ? riddenPenalty : 1);
                const v = linkTo[link];
                if (alt < dist[v]) {
                    dist[v] = alt;
                    this.push(v, alt);
                }
            }
        }
        return results;
    }

    private indexFor(id: string): number {
        const known = this.indexOf.get(id);
        if (known !== undefined) return known;
        const index = this.ids.length;
        this.indexOf.set(id, index);
        this.ids.push(id);
        this.firstLink.push(-1);
        this.endLink.push(-1);
        this.dist.push(Infinity);
        return index;
    }

    private loadLinks(node: number): void {
        const id = this.ids[node];
        this.firstLink[node] = this.linkTo.length;
        for (const link of this.network.getNode(id)?.links ?? []) {
            if (String(link.fromId) !== id) continue;
            this.linkTo.push(this.indexFor(String(link.toId)));
            this.linkWeight.push(link.data.weight);
            this.linkRidden.push(!!link.data.isRidden);
        }
        this.endLink[node] = this.linkTo.length;
    }

    private push(node: number, key: number): void {
        const { heapKeys: keys, heapNodes: nodes } = this;
        let i = keys.length;
        keys.push(key);
        nodes.push(node);
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (keys[parent] <= key) break;
            keys[i] = keys[parent];
            nodes[i] = nodes[parent];
            i = parent;
        }
        keys[i] = key;
        nodes[i] = node;
    }

    private pop(): number {
        const { heapKeys: keys, heapNodes: nodes } = this;
        const top = nodes[0];
        const key = keys.pop()!;
        const node = nodes.pop()!;
        const n = keys.length;
        if (n === 0) return top;
        let i = 0;
        while (true) {
            let child = 2 * i + 1;
            if (child >= n) break;
            if (child + 1 < n && keys[child + 1] < keys[child]) child++;
            if (keys[child] >= key) break;
            keys[i] = keys[child];
            nodes[i] = nodes[child];
            i = child;
        }
        keys[i] = key;
        nodes[i] = node;
        return top;
    }
}
