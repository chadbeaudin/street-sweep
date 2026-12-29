package com.streetsweep.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RestartLimiterTest {
    @Test fun `stops restarting after repeated crashes and allows it again once they age out (#358)`() {
        val limiter = RestartLimiter(maxRestarts = 2, windowMs = 60_000)
        assertTrue(limiter.allow(0))
        assertTrue(limiter.allow(10_000))
        assertFalse(limiter.allow(20_000))
        assertFalse(limiter.allow(60_000))
        assertTrue(limiter.allow(70_001))
    }
}
