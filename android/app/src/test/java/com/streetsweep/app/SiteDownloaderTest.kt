package com.streetsweep.app

import com.sun.net.httpserver.HttpServer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.net.InetSocketAddress

class SiteDownloaderTest {
    private lateinit var site: HttpServer
    private lateinit var elsewhere: HttpServer
    private var cookieSeen: String? = null
    private var elsewhereHit = false

    private val siteUrl get() = "http://127.0.0.1:${site.address.port}"
    private val elsewhereUrl get() = "http://127.0.0.1:${elsewhere.address.port}"
    private val downloader get() = SiteDownloader(NavigationPolicy(siteUrl)) { "session=secret" }

    @Before fun start() {
        site = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/file") { ex ->
                cookieSeen = ex.requestHeaders.getFirst("Cookie")
                val body = "route".toByteArray()
                ex.responseHeaders.add("Content-Type", "application/gpx+xml")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            createContext("/hop") { ex -> redirect(ex, "/file") }
            createContext("/away") { ex -> redirect(ex, "$elsewhereUrl/steal") }
            createContext("/loop") { ex -> redirect(ex, "/loop") }
            createContext("/missing") { ex -> ex.sendResponseHeaders(404, -1); ex.close() }
            start()
        }
        elsewhere = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/steal") { ex -> elsewhereHit = true; ex.sendResponseHeaders(200, -1); ex.close() }
            start()
        }
    }

    @After fun stop() {
        site.stop(0)
        elsewhere.stop(0)
    }

    private fun redirect(ex: com.sun.net.httpserver.HttpExchange, location: String) {
        ex.responseHeaders.add("Location", location)
        ex.sendResponseHeaders(302, -1)
        ex.close()
    }

    @Test fun `downloads from our site with the session cookie`() {
        val download = downloader.download("$siteUrl/file", "ua")
        assertArrayEquals("route".toByteArray(), download.bytes)
        assertEquals("application/gpx+xml", download.contentType)
        assertEquals("session=secret", cookieSeen)
    }

    @Test fun `follows redirects that stay on our site`() {
        assertArrayEquals("route".toByteArray(), downloader.download("$siteUrl/hop", "ua").bytes)
    }

    @Test fun `never follows a redirect off our site, so the cookie stays home (#358)`() {
        assertThrows(IOException::class.java) { downloader.download("$siteUrl/away", "ua") }
        assertFalse(elsewhereHit)
    }

    @Test fun `refuses a URL that is not our site`() {
        assertThrows(IOException::class.java) { downloader.download("$elsewhereUrl/steal", "ua") }
        assertFalse(elsewhereHit)
    }

    @Test fun `gives up on redirect loops and error responses`() {
        assertThrows(IOException::class.java) { downloader.download("$siteUrl/loop", "ua") }
        assertThrows(IOException::class.java) { downloader.download("$siteUrl/missing", "ua") }
    }

    @Test fun `resolves relative redirects and rejects other hosts or schemes`() {
        val policy = NavigationPolicy("https://streetsweep.fly.dev")
        val d = SiteDownloader(policy) { null }
        assertEquals("https://streetsweep.fly.dev/api/x.gpx", d.redirectTarget("https://streetsweep.fly.dev/api/export", "x.gpx"))
        assertNull(d.redirectTarget("https://streetsweep.fly.dev/a", "https://evil.test/x"))
        assertNull(d.redirectTarget("https://streetsweep.fly.dev/a", "http://streetsweep.fly.dev/x"))
        assertNull(d.redirectTarget("https://streetsweep.fly.dev/a", null))
    }
}
