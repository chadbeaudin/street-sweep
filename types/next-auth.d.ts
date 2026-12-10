import 'next-auth';

declare module 'next-auth' {
    interface Session {
        user: {
            id: string;
            athleteId?: string | null;
            isAdmin?: boolean;
            stravaConnected?: boolean;
            name?: string | null;
            email?: string | null;
            image?: string | null;
        };
    }

    interface User {
        athleteId?: string | null;
        isAdmin?: boolean;
    }
}
