/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { StravaCreditToggle } from './StravaCreditToggle';

jest.mock('next-auth/react', () => ({ signIn: jest.fn() }));

function mockAccount(settings: object) {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => settings }) as jest.Mock;
}

describe('StravaCreditToggle', () => {
    it('explains why Strava needs reconnecting', async () => {
        mockAccount({ hasStravaAccount: true, creditRoutesOnStrava: false, canWriteToStrava: false });
        render(<StravaCreditToggle />);
        expect(await screen.findByText('Reconnect Strava')).toBeTruthy();
        expect(screen.getByText('Needed to credit StreetSweep on rides that follow your routes')).toBeTruthy();
    });

    it('shows the credit toggle once Strava allows activity updates', async () => {
        mockAccount({ hasStravaAccount: true, creditRoutesOnStrava: true, canWriteToStrava: true });
        render(<StravaCreditToggle />);
        expect(await screen.findByText('Credit StreetSweep on Strava rides')).toBeTruthy();
    });
});
