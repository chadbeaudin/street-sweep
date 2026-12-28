/**
 * @jest-environment jsdom
 */

import { render } from '@testing-library/react';
import ServiceWorkerRegister from './ServiceWorkerRegister';

const register = jest.fn();
const unregister = jest.fn();
const getRegistrations = jest.fn();
let worker: EventTarget;
const originalEnv = process.env.NODE_ENV;

function setNodeEnv(value: string) {
    Object.defineProperty(process.env, 'NODE_ENV', { value, configurable: true, writable: true });
}

beforeEach(() => {
    register.mockResolvedValue(undefined);
    unregister.mockResolvedValue(true);
    getRegistrations.mockResolvedValue([{ unregister }, { unregister }]);
    worker = Object.assign(new EventTarget(), { register, getRegistrations });
    Object.defineProperty(navigator, 'serviceWorker', {
        value: worker,
        configurable: true,
    });
});

afterEach(() => setNodeEnv(originalEnv as string));

function setReadyState(value: DocumentReadyState) {
    Object.defineProperty(document, 'readyState', { value, configurable: true });
}

describe('ServiceWorkerRegister', () => {
    it('unregisters existing workers and never registers one in development', async () => {
        setNodeEnv('development');
        render(<ServiceWorkerRegister />);
        window.dispatchEvent(new Event('load'));
        await Promise.resolve();
        await Promise.resolve();

        expect(getRegistrations).toHaveBeenCalled();
        expect(unregister).toHaveBeenCalledTimes(2);
        expect(register).not.toHaveBeenCalled();
    });

    it('registers a worker for this release once a page still loading has loaded (#314)', () => {
        setNodeEnv('production');
        process.env.NEXT_PUBLIC_APP_VERSION = '1.2.3';
        setReadyState('interactive');
        render(<ServiceWorkerRegister />);
        expect(register).not.toHaveBeenCalled();
        window.dispatchEvent(new Event('load'));

        expect(register).toHaveBeenCalledTimes(1);
        expect(register).toHaveBeenCalledWith('/sw.js?v=1.2.3');
        expect(getRegistrations).not.toHaveBeenCalled();
    });

    it('registers right away when the page finished loading before React started (#314)', () => {
        setNodeEnv('production');
        setReadyState('complete');
        render(<ServiceWorkerRegister />);
        expect(register).toHaveBeenCalledTimes(1);
    });

    it('saves the build files the page loaded before the worker took over (#314)', () => {
        setNodeEnv('production');
        setReadyState('complete');
        const chunk = `${window.location.origin}/_next/static/chunks/map.js`;
        const loaded = [chunk, `${window.location.origin}/api/health`, 'https://tiles.test/_next/static/x.png'];
        Object.defineProperty(performance, 'getEntriesByType', { value: () => loaded.map(name => ({ name })), configurable: true });
        const fetchMock = jest.fn().mockResolvedValue({});
        global.fetch = fetchMock;

        const { unmount } = render(<ServiceWorkerRegister />);
        worker.dispatchEvent(new Event('controllerchange'));
        expect(fetchMock.mock.calls).toEqual([[chunk]]);

        unmount();
        worker.dispatchEvent(new Event('controllerchange'));
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
