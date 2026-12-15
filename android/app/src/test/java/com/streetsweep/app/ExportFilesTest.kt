package com.streetsweep.app

import org.junit.Assert.assertEquals
import org.junit.Test

class ExportFilesTest {
    @Test fun `keeps ordinary export names`() {
        assertEquals("my_route.fit", ExportFiles.safeName("my_route.fit"))
        assertEquals("Loop 3.gpx", ExportFiles.safeName("Loop 3.gpx"))
    }

    @Test fun `strips path traversal and unsafe characters`() {
        assertEquals("passwd", ExportFiles.safeName("../../etc/passwd"))
        assertEquals("a_b_.gpx", ExportFiles.safeName("a:b*.gpx"))
        assertEquals("hidden", ExportFiles.safeName(".hidden"))
        assertEquals("streetsweep-export", ExportFiles.safeName(""))
        assertEquals(120, ExportFiles.safeName("x".repeat(500)).length)
    }

    @Test fun `picks a mime type from the extension first`() {
        assertEquals("application/gpx+xml", ExportFiles.mimeFor("r.GPX", "text/plain"))
        assertEquals("application/vnd.ant.fit", ExportFiles.mimeFor("r.fit", ""))
        assertEquals("text/csv", ExportFiles.mimeFor("r.csv", "text/csv"))
        assertEquals("application/octet-stream", ExportFiles.mimeFor("r.bin", ""))
    }
}
