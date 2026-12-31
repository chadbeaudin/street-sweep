import Testing
@testable import StreetSweep

struct ReloadLimiterTests {
    @Test func `stops reloading after repeated crashes and allows it again once they age out (#358)`() {
        var limiter = ReloadLimiter(maxReloads: 2, window: 60)
        let allowed = [0, 10, 20, 60, 71].map { limiter.allow(now: $0) }
        #expect(allowed == [true, true, false, false, true])
    }
}
