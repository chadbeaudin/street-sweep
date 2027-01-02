/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import PrivacyPolicyPage from './page';

it('says other users cannot see your data, with no leaderboard exception (#394)', () => {
    const { container } = render(<PrivacyPolicyPage />);
    expect(screen.getByText(/Other StreetSweep users cannot see or access/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/leaderboard/i);
});
