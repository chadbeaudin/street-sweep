import { SizedCache } from './sizedCache';

const keys = (c: SizedCache<string>) => [...c].map(([k]) => k);

describe('SizedCache (#304)', () => {
    it('evicts the oldest entries to stay under the total size', () => {
        const c = new SizedCache<string>(10, 100);
        c.set('a', 'A', 40); c.set('b', 'B', 40); c.set('c', 'C', 40);
        expect(keys(c)).toEqual(['b', 'c']);
        expect(c.size).toBe(80);
    });

    it('evicts the oldest entries to stay under the entry count', () => {
        const c = new SizedCache<string>(2, 100);
        c.set('a', 'A', 1); c.set('b', 'B', 1); c.set('c', 'C', 1);
        expect(keys(c)).toEqual(['b', 'c']);
    });

    it('keeps the newest entry even when it alone is over the limit', () => {
        const c = new SizedCache<string>(10, 100);
        c.set('a', 'A', 40); c.set('huge', 'H', 500);
        expect(keys(c)).toEqual(['huge']);
        c.set('b', 'B', 40);
        expect(keys(c)).toEqual(['b']);
    });

    it('counts a replaced or deleted entry only once', () => {
        const c = new SizedCache<string>(10, 100);
        c.set('a', 'A', 40); c.set('a', 'A2', 10);
        expect([c.get('a'), c.size, c.count]).toEqual(['A2', 10, 1]);
        c.delete('a'); c.delete('a');
        expect([c.size, c.count]).toEqual([0, 0]);
    });

    it('evicts a touched entry last', () => {
        const c = new SizedCache<string>(2, 100);
        c.set('a', 'A', 1); c.set('b', 'B', 1); c.touch('a'); c.set('c', 'C', 1);
        expect(keys(c)).toEqual(['a', 'c']);
    });

    it('makes room ahead of time, emptying itself if it has to', () => {
        const c = new SizedCache<string>(10, 100);
        c.set('a', 'A', 40); c.set('b', 'B', 40);
        c.makeRoom(50);
        expect(keys(c)).toEqual(['b']);
        c.makeRoom(500);
        expect(c.count).toBe(0);
    });
});
