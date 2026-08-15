import Foundation

enum ApplicationLaunchControl {
    private static let markerName = "Disable Automatic Launch"

    static func clearUserQuit() throws {
        let marker = try markerURL()
        if FileManager.default.fileExists(atPath: marker.path) {
            try FileManager.default.removeItem(at: marker)
        }
    }

    static func recordUserQuit() throws {
        let marker = try markerURL()
        try FileManager.default.createDirectory(
            at: marker.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data().write(to: marker, options: .atomic)
    }

    private static func markerURL() throws -> URL {
        guard let applicationSupport = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first else {
            throw CocoaError(.fileNoSuchFile)
        }
        return applicationSupport
            .appendingPathComponent("Nostos", isDirectory: true)
            .appendingPathComponent(markerName)
    }
}
