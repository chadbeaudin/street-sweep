/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';

const mockSignIn = jest.fn();
jest.mock('next-auth/react', () => ({ signIn: (...args: unknown[]) => mockSignIn(...args) }));

import StravaSignInRedirect from './StravaSignInRedirect';

it('starts Strava sign-in with the given callback and shows its children', () => {
    render(<StravaSignInRedirect callbackUrl="/api/auth/mobile/complete?challenge=x"><p>Signing in</p></StravaSignInRedirect>);
    expect(mockSignIn).toHaveBeenCalledWith('strava', { callbackUrl: '/api/auth/mobile/complete?challenge=x' });
    expect(screen.getByText('Signing in')).toBeInTheDocument();
});
