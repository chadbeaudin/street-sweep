import type { Metadata } from 'next';

export const metadata: Metadata = {
    title: 'Privacy Policy - StreetSweep',
};

export default function PrivacyPolicyPage() {
    return (
        <main className="max-w-3xl mx-auto px-6 py-12 text-gray-800">
            <h1 className="text-3xl font-bold mb-2">Privacy Policy</h1>
            <p className="text-sm text-gray-500 mb-8">Last updated: December 28, 2026</p>

            <p className="mb-6">
                StreetSweep (&quot;we&quot;, &quot;us&quot;) helps cyclists and runners find and route streets
                they haven&apos;t covered yet. This policy explains what data StreetSweep
                collects, how it&apos;s used, and your choices.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Information We Collect</h2>
            <ul className="list-disc pl-6 space-y-2 mb-6">
                <li>
                    <strong>Account information:</strong> if you sign in with Strava, we
                    store your name and profile image as provided by Strava.
                </li>
                <li>
                    <strong>Activity and GPS data:</strong> if you connect Strava or Ride
                    with GPS, we import your activity GPS traces (routes/polylines) so we
                    can determine which streets you&apos;ve already ridden or run. We do not
                    import photos, comments, or other social content from these services.
                </li>
                <li>
                    <strong>Routes you create:</strong> routes and collections you generate
                    or save within StreetSweep are stored so you can access them later.
                </li>
                <li>
                    <strong>OAuth tokens:</strong> access and refresh tokens issued by
                    connected services (Strava, Ride with GPS) are stored so we can
                    keep your connection active without asking you to re-authenticate
                    repeatedly.
                </li>
            </ul>

            <h2 className="text-xl font-semibold mt-8 mb-2">How We Use Your Information</h2>
            <ul className="list-disc pl-6 space-y-2 mb-6">
                <li>To generate street-coverage routes and maps for your account.</li>
                <li>To keep your connected accounts (Strava, Ride with GPS) linked.</li>
                <li>To save and let you retrieve your generated routes and collections.</li>
                <li>
                    To show you on the leaderboard, only if you turn on &quot;Show me on the
                    leaderboard&quot;.
                </li>
            </ul>
            <p className="mb-6">
                We do not sell your personal information, and we do not use your GPS or
                activity data for advertising.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Your Data Is Private Unless You Join the Leaderboard</h2>
            <p className="mb-6">
                Your account, activity, and route data are private to your account.
                Other StreetSweep users cannot see or access your GPS traces, ridden
                streets, saved routes, or collections. StreetSweep staff do not access
                individual user data except as needed to operate the Service (e.g.
                debugging an error you report) or where required by law.
            </p>
            <p className="mb-2">
                The one exception is the leaderboard, which is optional and off by default.
                If you turn on &quot;Show me on the leaderboard&quot;, everyone signed in to
                StreetSweep can see:
            </p>
            <ul className="list-disc pl-6 space-y-2 mb-4">
                <li>your first name and last initial;</li>
                <li>
                    your cycling Eddington number, which we calculate from your Strava
                    activities;
                </li>
                <li>how many routes you have exported from StreetSweep; and</li>
                <li>the total distance of those routes.</li>
            </ul>
            <p className="mb-6">
                The leaderboard never shows your activities, GPS traces, routes, locations,
                or heart rate, power, or weight. You can turn it off in the leaderboard at any
                time, which removes you from it right away.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Third-Party Services</h2>
            <p className="mb-6">
                StreetSweep integrates with third-party services (Strava, Ride with GPS,
                OpenStreetMap/Overpass) to provide its functionality. Your use
                of those services is also governed by their own privacy policies and
                terms.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Data Retention &amp; Deletion</h2>
            <p className="mb-6">
                We retain your account, activity, and route data for as long as your
                account is active. You may request deletion of your account and
                associated data at any time by contacting us at the email below; we will
                also revoke any connected OAuth tokens on request.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Data Security</h2>
            <p className="mb-6">
                We take reasonable technical and organizational measures to protect your
                data, including encrypted connections (HTTPS) and access controls on our
                database and infrastructure. No method of storage or transmission is
                completely secure, and we cannot guarantee absolute security.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Children&apos;s Privacy</h2>
            <p className="mb-6">
                StreetSweep is not directed to children under 13, and we do not knowingly
                collect personal information from children under 13.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Changes to This Policy</h2>
            <p className="mb-6">
                We may update this policy from time to time. Material changes will be
                reflected by updating the &quot;Last updated&quot; date above.
            </p>

            <h2 className="text-xl font-semibold mt-8 mb-2">Contact Us</h2>
            <p className="mb-6">
                Questions about this policy or your data? Contact us at{' '}
                <a href="mailto:chadbeaudin@gmail.com" className="text-blue-600 underline">
                    chadbeaudin@gmail.com
                </a>.
            </p>
        </main>
    );
}
