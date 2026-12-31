import Foundation
import Testing
@testable import StreetSweep

struct ExportFilesTests {
    private let exports = ExportFiles(directory: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))

    @Test(arguments: [
        ("my_route.fit", "my_route.fit"),
        ("../../etc/passwd", "passwd"),
        ("..", "streetsweep-export"),
        ("", "streetsweep-export"),
    ])
    func `keeps exports inside their folder`(suggested: String, saved: String) throws {
        defer { exports.clear() }
        #expect(try exports.destination(for: suggested).path() == exports.directory.appending(path: saved).path())
    }

    @Test func `makes room to export the same route again`() throws {
        defer { exports.clear() }
        try Data("first".utf8).write(to: exports.destination(for: "a.gpx"))
        #expect(try !FileManager.default.fileExists(atPath: exports.destination(for: "a.gpx").path()))
    }

    @Test func `clears old exports, and has nothing to clear before the first one`() throws {
        exports.clear()
        try Data("route".utf8).write(to: exports.destination(for: "a.gpx"))
        exports.clear()
        #expect(!FileManager.default.fileExists(atPath: exports.directory.path()))
    }
}
