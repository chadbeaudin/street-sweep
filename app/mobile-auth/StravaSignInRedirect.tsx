'use client';

import { useEffect } from 'react';
import { signIn } from 'next-auth/react';

export default function StravaSignInRedirect({ callbackUrl, children }: { callbackUrl: string; children: React.ReactNode }) {
    useEffect(() => {
        signIn('strava', { callbackUrl });
    }, [callbackUrl]);
    return <>{children}</>;
}
