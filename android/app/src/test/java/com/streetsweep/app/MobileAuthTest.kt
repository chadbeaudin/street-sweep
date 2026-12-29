package com.streetsweep.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileAuthTest {
    @Test fun `verifier is 43 url-safe characters and unique`() {
        val a = MobileAuth.newVerifier()
        assertTrue(Regex("^[A-Za-z0-9_-]{43}$").matches(a))
        assertNotEquals(a, MobileAuth.newVerifier())
    }

    @Test fun `challenge matches the server's base64url SHA-256`() {
        // Same value Node gives for createHash('sha256').update('v'.repeat(64)).digest('base64url').
        val expected = java.util.Base64.getUrlEncoder().withoutPadding()
            .encodeToString(java.security.MessageDigest.getInstance("SHA-256").digest("v".repeat(64).toByteArray()))
        assertEquals(expected, MobileAuth.challengeFor("v".repeat(64)))
        assertEquals(43, MobileAuth.challengeFor("anything").length)
    }

    @Test fun `RFC 7636 test vector`() {
        assertEquals(
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            MobileAuth.challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        )
    }

    @Test fun `builds sign-in and exchange URLs`() {
        val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        assertEquals(
            "https://s.test/mobile-auth?challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            MobileAuth.signInUrl("https://s.test", verifier),
        )
        assertEquals("https://s.test/api/auth/mobile/exchange", MobileAuth.exchangeUrl("https://s.test"))
    }

    @Test fun `posts the code and verifier as a form, not in the URL (#358)`() {
        assertEquals("code=a%2Bb&verifier=v%26w", String(MobileAuth.exchangeForm("a+b", "v&w"), Charsets.UTF_8))
    }

    @Test fun `exchanges a new code once and ignores the same callback delivered again`() {
        assertEquals(CallbackAction.EXCHANGE, MobileAuth.callbackAction("a", "verifier", null))
        assertEquals(CallbackAction.ALREADY_HANDLED, MobileAuth.callbackAction("a", null, "a"))
    }

    @Test fun `an old callback does not use up the verifier of a sign-in in progress`() {
        assertEquals(CallbackAction.ALREADY_HANDLED, MobileAuth.callbackAction("a", "next-verifier", "a"))
        assertEquals(CallbackAction.EXCHANGE, MobileAuth.callbackAction("b", "next-verifier", "a"))
    }

    @Test fun `a code with no sign-in in progress is expired`() {
        assertEquals(CallbackAction.EXPIRED, MobileAuth.callbackAction("b", null, "a"))
        assertEquals(CallbackAction.EXPIRED, MobileAuth.callbackAction("b", null, null))
    }

    @Test fun `parses the code from the app callback only`() {
        assertEquals("abc-_1", MobileAuth.codeFromCallback("streetsweep://auth/callback?code=abc-_1"))
        assertEquals("a b", MobileAuth.codeFromCallback("streetsweep://auth/callback?x=1&code=a%20b"))
        assertNull(MobileAuth.codeFromCallback("streetsweep://auth/callback"))
        assertNull(MobileAuth.codeFromCallback("streetsweep://auth/callback?code="))
        assertNull(MobileAuth.codeFromCallback("streetsweep://other/callback?code=abc"))
        assertNull(MobileAuth.codeFromCallback("https://auth/callback?code=abc"))
    }
}
