import { redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { isValidChallenge } from '@/lib/mobileAuth';
import StravaSignInRedirect from './StravaSignInRedirect';

export const dynamic = 'force-dynamic';

// Opened by the Android app in a Chrome Custom Tab: signs in with Strava here,
// then /api/auth/mobile/complete hands the session back to the app.
export default async function MobileAuthPage({ searchParams }: { searchParams: Promise<{ challenge?: string | string[] }> }) {
    const { challenge } = await searchParams;
    if (!isValidChallenge(challenge)) {
        return <MobileAuthMessage text="This sign-in link is invalid. Return to the StreetSweep app and try again." />;
    }
    const completeUrl = `/api/auth/mobile/complete?challenge=${challenge}`;
    const session = await getServerSession(authOptions);
    if (session?.user?.id) redirect(completeUrl);
    return (
        <StravaSignInRedirect callbackUrl={completeUrl}>
            <MobileAuthMessage text="Signing in with Strava…" />
        </StravaSignInRedirect>
    );
}

function MobileAuthMessage({ text }: { text: string }) {
    return <div className="flex min-h-screen items-center justify-center p-4 text-center text-gray-700 dark:text-gray-200">{text}</div>;
}
