/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import PrivacyPolicyPage from './page';

it('discloses what the opt-in leaderboard shows other riders (#334)', () => {
    render(<PrivacyPolicyPage />);
    expect(screen.getByText(/optional and off by default/)).toBeTruthy();
    for (const shared of [/first name and last initial/, /cycling Eddington numbers for distance, minutes of moving time and\s+elevation gained/, /how many routes you have exported/]) {
        expect(screen.getByText(shared)).toBeTruthy();
    }
    expect(screen.queryByText(/total distance of those routes/)).toBeNull();
});
