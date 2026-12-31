import { redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { handoffQuery, isValidChallenge } from '@/lib/mobileAuth';
import StravaSignInRedirect from './StravaSignInRedirect';

export const dynamic = 'force-dynamic';

type Query = { challenge?: string | string[]; platform?: string | string[] };

// Opened by the mobile apps in the system browser: signs in with Strava here,
// then /api/auth/mobile/complete hands the session back to the app.
export default async function MobileAuthPage({ searchParams }: { searchParams: Promise<Query> }) {
    const { challenge, platform } = await searchParams;
    if (!isValidChallenge(challenge)) {
        return <MobileAuthMessage text="This sign-in link is invalid. Return to the StreetSweep app and try again." />;
    }
    const completeUrl = `/api/auth/mobile/complete?${handoffQuery(challenge, platform)}`;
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
