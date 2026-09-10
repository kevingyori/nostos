import Foundation

enum CommandLineToolInstaller {
    enum InstallError: LocalizedError {
        case missingTool
        case destinationExists(String)
        case noInstallDirectory

        var errorDescription: String? {
            switch self {
            case .missingTool:
                return "The bundled nostos command line tool could not be found."
            case let .destinationExists(path):
                return """
                    \(path) already exists and is not a Nostos symlink. \
                    Remove it and try again.
                    """
            case .noInstallDirectory:
                return """
                    Neither /usr/local/bin nor ~/.local/bin could be written. \
                    Create one of them and try again.
                    """
            }
        }
    }

    static func install() throws -> URL {
        let tool = Bundle.main.bundleURL
            .appendingPathComponent("Contents", isDirectory: true)
            .appendingPathComponent("Helpers", isDirectory: true)
            .appendingPathComponent("nostos")
        guard FileManager.default.isExecutableFile(atPath: tool.path) else {
            throw InstallError.missingTool
        }

        let fileManager = FileManager.default
        let candidates = [
            URL(fileURLWithPath: "/usr/local/bin/nostos"),
            fileManager.homeDirectoryForCurrentUser
                .appendingPathComponent(".local", isDirectory: true)
                .appendingPathComponent("bin", isDirectory: true)
                .appendingPathComponent("nostos")
        ]

        for destination in candidates {
            let directory = destination.deletingLastPathComponent()
            do {
                try fileManager.createDirectory(
                    at: directory,
                    withIntermediateDirectories: true
                )
            } catch {
                continue
            }
            guard fileManager.isWritableFile(atPath: directory.path) else {
                continue
            }

            if let attributes = try? fileManager.attributesOfItem(
                atPath: destination.path
            ) {
                guard attributes[.type] as? FileAttributeType
                    == .typeSymbolicLink else {
                    throw InstallError.destinationExists(destination.path)
                }
                try fileManager.removeItem(at: destination)
            }

            try fileManager.createSymbolicLink(
                at: destination,
                withDestinationURL: tool
            )
            return destination
        }

        throw InstallError.noInstallDirectory
    }
}
