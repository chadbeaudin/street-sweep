import { ExternalLink } from 'lucide-react';
import type { ActivityRef } from '@/lib/statsInsights';

function formatActivityTooltip(ref: ActivityRef): string {
    const parts: string[] = [];
    if (ref.name) parts.push(ref.name);
    if (ref.date) {
        const d = new Date(ref.date);
        if (!Number.isNaN(d.getTime())) {
            parts.push(d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }));
        }
    }
    return parts.length > 0 ? `${parts.join(' · ')} — View on Strava` : 'View on Strava';
}

export function ActivityLink({
    activity,
    className = '',
    iconClassName = 'w-3 h-3 opacity-60 group-hover/link:opacity-100 shrink-0',
    children,
}: {
    activity?: ActivityRef | null;
    className?: string;
    iconClassName?: string;
    children: React.ReactNode;
}) {
    if (!activity?.id) return <>{children}</>;
    return (
        <a
            href={`https://www.strava.com/activities/${activity.id}`}
            target="_blank"
            rel="noopener noreferrer"
            title={formatActivityTooltip(activity)}
            className={`group/link inline-flex items-baseline gap-1 hover:text-indigo-600 hover:underline decoration-indigo-400/70 underline-offset-2 transition-colors ${className}`}
        >
            {children}
            <ExternalLink className={`self-center ${iconClassName}`} aria-hidden="true" />
        </a>
    );
}
