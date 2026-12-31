import Foundation

// A page that keeps crashing WebKit's process would otherwise reload forever (#358).
struct ReloadLimiter {
    let maxReloads: Int
    let window: TimeInterval
    private var reloads: [TimeInterval] = []

    init(maxReloads: Int, window: TimeInterval) {
        self.maxReloads = maxReloads
        self.window = window
    }

    mutating func allow(now: TimeInterval) -> Bool {
        reloads.removeAll { now - $0 > window }
        guard reloads.count < maxReloads else { return false }
        reloads.append(now)
        return true
    }
}
