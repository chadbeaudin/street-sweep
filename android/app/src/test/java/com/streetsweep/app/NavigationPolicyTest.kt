package com.streetsweep.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NavigationPolicyTest {
    private val policy = NavigationPolicy("https://streetsweep.fly.dev")

    @Test fun `own site loads in the WebView`() {
        assertEquals(NavigationAction.LOAD, policy.decide("https://streetsweep.fly.dev/stats?x=1"))
        assertEquals(NavigationAction.LOAD, policy.decide("https://STREETSWEEP.fly.dev/"))
    }

    @Test fun `Strava OAuth starts native sign-in`() {
        assertEquals(NavigationAction.STRAVA_SIGN_IN, policy.decide("https://www.strava.com/oauth/authorize?client_id=1"))
        assertEquals(NavigationAction.STRAVA_SIGN_IN, policy.decide("https://strava.com/oauth/mobile/authorize"))
        assertEquals(
            NavigationAction.STRAVA_SIGN_IN,
            policy.decide("https://www.strava.com/api/v3/oauth/authorize?client_id=1&scope=read%2Cactivity%3Aread&response_type=code&redirect_uri=https%3A%2F%2Fstreetsweep.fly.dev%2Fapi%2Fauth%2Fcallback%2Fstrava&state=abc"),
        )
    }

    @Test fun `other Strava pages open externally`() {
        assertEquals(NavigationAction.EXTERNAL, policy.decide("https://www.strava.com/activities/123"))
        assertEquals(NavigationAction.EXTERNAL, policy.decide("https://www.strava.com/api/v3/athlete"))
    }

    @Test fun `lookalike hosts are not treated as Strava or the site`() {
        assertEquals(NavigationAction.EXTERNAL, policy.decide("https://evilstrava.com/oauth/authorize"))
        assertEquals(NavigationAction.EXTERNAL, policy.decide("https://streetsweep.fly.dev.evil.com/"))
        assertEquals(NavigationAction.EXTERNAL, policy.decide("http://streetsweep.fly.dev/"))
    }

    @Test fun `route-sharing account login stays in the WebView but its other pages do not`() {
        assertEquals(NavigationAction.LOAD, policy.decide("https://ridewithgps.com/oauth/authorize?client_id=x"))
        assertEquals(NavigationAction.LOAD, policy.decide("https://ridewithgps.com/login?redirect=%2Foauth"))
        assertEquals(NavigationAction.EXTERNAL, policy.decide("https://ridewithgps.com/routes/1"))
    }

    @Test fun `non-web schemes open externally and inline schemes load`() {
        assertEquals(NavigationAction.EXTERNAL, policy.decide("mailto:a@b.c"))
        assertEquals(NavigationAction.EXTERNAL, policy.decide("intent://x#Intent;end"))
        assertEquals(NavigationAction.LOAD, policy.decide("about:blank"))
        assertEquals(NavigationAction.LOAD, policy.decide("blob:https://streetsweep.fly.dev/abc"))
        assertEquals(NavigationAction.EXTERNAL, policy.decide("not a url"))
    }

    @Test fun `same-site check honours scheme and port`() {
        val local = NavigationPolicy("http://10.0.2.2:3888")
        assertTrue(local.isSameSite("http://10.0.2.2:3888/api/x"))
        assertFalse(local.isSameSite("http://10.0.2.2/"))
        assertTrue(policy.isSameSite("https://streetsweep.fly.dev:443/"))
        assertTrue(policy.isSameSite("https://streetsweep.fly.dev/"))
    }
}
