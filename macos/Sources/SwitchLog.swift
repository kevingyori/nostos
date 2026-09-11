import Foundation

/// Appends one JSON object per driven switch to
/// `~/Library/Logs/Nostos/switcher.log` so slow activations can be inspected
/// after the fact. Only the switcher path writes here; CLI commands do not.
///
/// The file is capped at `maxBytes`; when a write would exceed it the current
/// file is rotated to `switcher.log.1` and replaced. Logging never affects
/// switching: every failure is swallowed.
final class SwitchLog {
    static let shared = SwitchLog()

    private let fileManager: FileManager
    private let directoryURL: URL
    private let fileURL: URL
    private let maxBytes: Int

    init(
        directoryURL: URL? = nil,
        fileManager: FileManager = .default,
        maxBytes: Int = 1_048_576
    ) {
        self.fileManager = fileManager
        self.maxBytes = maxBytes
        let directory = directoryURL ?? fileManager
            .urls(for: .libraryDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Logs", isDirectory: true)
            .appendingPathComponent("Nostos", isDirectory: true)
        self.directoryURL = directory
        fileURL = directory.appendingPathComponent("switcher.log")
    }

    var logFileURL: URL {
        fileURL
    }

    /// Appends one entry. Callers sit on a single serial queue (the bridge
    /// queue), so the plain file write does not need a lock.
    func record(_ entry: [String: Any]) {
        var payload = entry
        payload["time"] = Self.iso8601.string(from: Date())
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(
                withJSONObject: payload,
                options: [.sortedKeys]
              ) else {
            return
        }

        do {
            try fileManager.createDirectory(
                at: directoryURL,
                withIntermediateDirectories: true
            )
            try rotateIfNeeded(adding: data.count + 1)
            if !fileManager.fileExists(atPath: fileURL.path) {
                fileManager.createFile(atPath: fileURL.path, contents: nil)
            }
            let handle = try FileHandle(forWritingTo: fileURL)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: data)
            try handle.write(contentsOf: Data([0x0A]))
        } catch {
            // Never let logging interfere with switching.
        }
    }

    private func rotateIfNeeded(adding bytes: Int) throws {
        guard fileManager.fileExists(atPath: fileURL.path),
              let attributes = try? fileManager.attributesOfItem(
                atPath: fileURL.path
              ),
              let size = attributes[.size] as? Int,
              size + bytes > maxBytes else {
            return
        }
        let rotated = fileURL.appendingPathExtension("1")
        try? fileManager.removeItem(at: rotated)
        try fileManager.moveItem(at: fileURL, to: rotated)
    }

    private static let iso8601: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [
            .withInternetDateTime,
            .withFractionalSeconds
        ]
        return formatter
    }()
}
