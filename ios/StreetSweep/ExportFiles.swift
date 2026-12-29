import Foundation

// Exported routes wait here while the share sheet hands them to another app.
struct ExportFiles {
    var directory = FileManager.default.temporaryDirectory.appending(path: "exports")

    func destination(for suggestedName: String) throws -> URL {
        let name = (suggestedName as NSString).lastPathComponent
        let file = directory.appending(path: ["", "/", ".", ".."].contains(name) ? "streetsweep-export" : name)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        // WebKit refuses to download over an existing file.
        try? FileManager.default.removeItem(at: file)
        return file
    }

    func clear() {
        try? FileManager.default.removeItem(at: directory)
    }
}
