import { signIn } from 'next-auth/react';

// Strava's own artwork, which its brand guidelines say to show unchanged at 48px high.
export function ConnectWithStravaButton({ onClick }: { onClick?: () => void }) {
    return (
        <button onClick={() => { signIn('strava'); onClick?.(); }} className="rounded-md hover:opacity-90 transition-opacity">
            <img src="/connect-with-strava.svg" alt="Connect with Strava" width={237} height={48} className="block max-w-none" />
        </button>
    );
}
