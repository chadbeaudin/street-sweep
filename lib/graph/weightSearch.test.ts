import createGraph from 'ngraph.graph';
import { WeightSearch } from './weightSearch';

interface Link { weight: number; isRidden?: boolean }

// Bellman-Ford: slow, but too simple to share a bug with the search under test.
function referenceWeights(nodes: string[], links: [string, string, Link][], from: string, penalty: number): Map<string, number> {
    const dist = new Map([[from, 0]]);
    for (let i = 0; i < nodes.length; i++) {
        for (const [u, v, l] of links) {
            const d = dist.get(u);
            if (d === undefined) continue;
            const alt = d + l.weight * (l.isRidden ? penalty : 1);
            if (alt < (dist.get(v) ?? Infinity)) dist.set(v, alt);
        }
    }
    return dist;
}

function graphOf(links: [string, string, Link][], nodes: string[] = []) {
    const g = createGraph<object, Link>({ multigraph: true });
    nodes.forEach(n => g.addNode(n, {}));
    links.forEach(([u, v, l]) => g.addLink(u, v, l));
    return g;
}

describe('WeightSearch (#306)', () => {
    it('matches a reference search on random one-way, ridden, parallel and disconnected streets', () => {
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        for (let round = 0; round < 20; round++) {
            const nodes = Array.from({ length: 30 }, (_, i) => `n${i}`);
            const links: [string, string, Link][] = Array.from({ length: 60 }, () => [
                nodes[Math.floor(random() * 30)], nodes[Math.floor(random() * 30)],
                { weight: 1 + Math.floor(random() * 500), isRidden: random() < 0.4 },
            ]);
            const search = new WeightSearch(graphOf(links, nodes));
            for (const penalty of [1, 4]) {
                const expected = referenceWeights(nodes, links, 'n0', penalty);
                expected.delete('n0');
                expect(new Map([...search.weightsFrom('n0', new Set(nodes), penalty)].sort())).toEqual(new Map([...expected].sort()));
            }
        }
    });

    it('reports only the targets asked for and leaves out unreachable or unknown ones', () => {
        const search = new WeightSearch(graphOf([['a', 'b', { weight: 5 }], ['b', 'c', { weight: 5 }]], ['island']));
        expect([...search.weightsFrom('a', new Set(['a', 'c', 'island', 'missing']), 1)]).toEqual([['c', 10]]);
        expect(search.weightsFrom('missing', new Set(['a']), 1).size).toBe(0);
        expect(search.weightsFrom('c', new Set(['a']), 1).size).toBe(0);
    });

    it('starts each search fresh', () => {
        const search = new WeightSearch(graphOf([['a', 'b', { weight: 5 }], ['b', 'a', { weight: 7 }]]));
        for (let i = 0; i < 3; i++) {
            expect(search.weightsFrom('a', new Set(['b']), 1).get('b')).toBe(5);
            expect(search.weightsFrom('b', new Set(['a']), 1).get('a')).toBe(7);
        }
    });
});
