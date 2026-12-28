/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import PrivacyPolicyPage from './page';

it('discloses what the opt-in leaderboard shows other riders (#334)', () => {
    render(<PrivacyPolicyPage />);
    expect(screen.getByText(/optional and off by default/)).toBeTruthy();
    for (const shared of [/first name and last initial/, /cycling Eddington number/, /how many routes you have exported/, /total distance of those routes/]) {
        expect(screen.getByText(shared)).toBeTruthy();
    }
});
