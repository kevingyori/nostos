import AppKit
import CryptoKit
import Foundation

struct BrowserExtensionInstallation {
    let directory: URL
    let extensionId: String
}

enum BrowserExtensionInstallerError: LocalizedError {
    case missingBundledExtension
    case missingNativeHost
    case invalidExtensionManifest
    case chromeNotInstalled

    var errorDescription: String? {
        switch self {
        case .missingBundledExtension:
            return "The bundled Chrome extension is missing."
        case .missingNativeHost:
            return "The bundled native messaging host is missing."
        case .invalidExtensionManifest:
            return "The bundled Chrome extension manifest is invalid."
        case .chromeNotInstalled:
            return "Google Chrome is not installed."
        }
    }
}

final class BrowserExtensionInstaller {
    private static let nativeHostName = "com.nostos.switcher"

    private let fileManager: FileManager
    private let bundle: Bundle

    init(
        fileManager: FileManager = .default,
        bundle: Bundle = .main
    ) {
        self.fileManager = fileManager
        self.bundle = bundle
    }

    func install() throws -> BrowserExtensionInstallation {
        let bundledExtension = try bundledExtensionURL()
        let nativeHost = try nativeHostURL()

        let applicationSupport = try applicationSupportDirectory()
        let extensionDirectory = applicationSupport.appendingPathComponent(
            "Chrome Extension",
            isDirectory: true
        )
        let stagedExtension = applicationSupport.appendingPathComponent(
            ".Chrome Extension-\(UUID().uuidString)",
            isDirectory: true
        )

        try fileManager.createDirectory(
            at: applicationSupport,
            withIntermediateDirectories: true
        )
        try fileManager.copyItem(
            at: bundledExtension,
            to: stagedExtension
        )
        if fileManager.fileExists(atPath: extensionDirectory.path) {
            try fileManager.removeItem(at: extensionDirectory)
        }
        try fileManager.moveItem(
            at: stagedExtension,
            to: extensionDirectory
        )

        let extensionId = try extensionId(
            manifestURL: extensionDirectory.appendingPathComponent(
                "manifest.json"
            )
        )
        try installNativeHostManifest(
            extensionId: extensionId,
            nativeHost: nativeHost
        )

        return BrowserExtensionInstallation(
            directory: extensionDirectory,
            extensionId: extensionId
        )
    }

    func refreshNativeHostManifest() throws {
        let nativeHost = try nativeHostURL()
        if try hasUsableExternalNativeHost(otherThan: nativeHost) {
            return
        }
        let manifestURL = try bundledExtensionURL()
            .appendingPathComponent("manifest.json")
        try installNativeHostManifest(
            extensionId: try extensionId(manifestURL: manifestURL),
            nativeHost: nativeHost
        )
    }

    func openChromeExtensions(
        completion: @escaping (Error?) -> Void
    ) throws {
        guard let chromeURL = NSWorkspace.shared.urlForApplication(
            withBundleIdentifier: "com.google.Chrome"
        ) else {
            throw BrowserExtensionInstallerError.chromeNotInstalled
        }

        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = ["chrome://extensions"]
        configuration.activates = true
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(
            at: chromeURL,
            configuration: configuration
        ) { _, error in
            completion(error)
        }
    }

    private func applicationSupportDirectory() throws -> URL {
        guard let directory = fileManager.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first else {
            throw CocoaError(.fileNoSuchFile)
        }
        return directory.appendingPathComponent("Nostos", isDirectory: true)
    }

    private func bundledExtensionURL() throws -> URL {
        guard let resources = bundle.resourceURL else {
            throw BrowserExtensionInstallerError.missingBundledExtension
        }
        let bundledExtension = resources.appendingPathComponent(
            "ChromeExtension",
            isDirectory: true
        )
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(
            atPath: bundledExtension.path,
            isDirectory: &isDirectory
        ), isDirectory.boolValue else {
            throw BrowserExtensionInstallerError.missingBundledExtension
        }
        return bundledExtension
    }

    private func nativeHostURL() throws -> URL {
        let nativeHost = bundle.bundleURL
            .appendingPathComponent("Contents", isDirectory: true)
            .appendingPathComponent("Helpers", isDirectory: true)
            .appendingPathComponent("NostosNativeHost")
        guard fileManager.isExecutableFile(atPath: nativeHost.path) else {
            throw BrowserExtensionInstallerError.missingNativeHost
        }
        return nativeHost
    }

    private func extensionId(manifestURL: URL) throws -> String {
        let data = try Data(contentsOf: manifestURL)
        guard
            let manifest = try JSONSerialization.jsonObject(with: data)
                as? [String: Any],
            let encodedKey = manifest["key"] as? String,
            let publicKey = Data(base64Encoded: encodedKey)
        else {
            throw BrowserExtensionInstallerError.invalidExtensionManifest
        }

        let digest = SHA256.hash(data: publicKey)
        return digest.prefix(16).flatMap { byte in
            [
                Character(UnicodeScalar(Int(byte >> 4) + 97)!),
                Character(UnicodeScalar(Int(byte & 0x0f) + 97)!)
            ]
        }.map(String.init).joined()
    }

    private func installNativeHostManifest(
        extensionId: String,
        nativeHost: URL
    ) throws {
        let manifestURL = try nativeHostManifestURL()
        let manifestDirectory = manifestURL.deletingLastPathComponent()
        try fileManager.createDirectory(
            at: manifestDirectory,
            withIntermediateDirectories: true
        )

        let manifest: [String: Any] = [
            "name": Self.nativeHostName,
            "description": "Nostos Chrome-to-switcher bridge",
            "path": nativeHost.path,
            "type": "stdio",
            "allowed_origins": [
                "chrome-extension://\(extensionId)/"
            ]
        ]
        var data = try JSONSerialization.data(
            withJSONObject: manifest,
            options: [.prettyPrinted, .sortedKeys]
        )
        data.append(0x0a)
        try data.write(
            to: manifestURL,
            options: .atomic
        )
    }

    private func hasUsableExternalNativeHost(
        otherThan bundledNativeHost: URL
    ) throws -> Bool {
        let manifestURL = try nativeHostManifestURL()
        guard fileManager.fileExists(atPath: manifestURL.path) else {
            return false
        }
        let data = try Data(contentsOf: manifestURL)
        guard
            let manifest = try JSONSerialization.jsonObject(with: data)
                as? [String: Any],
            let path = manifest["path"] as? String
        else {
            return false
        }

        let configuredHost = URL(fileURLWithPath: path)
        return configuredHost.lastPathComponent != "NostosNativeHost"
            && configuredHost != bundledNativeHost
            && fileManager.isExecutableFile(atPath: configuredHost.path)
    }

    private func nativeHostManifestURL() throws -> URL {
        let chromeRoot = try applicationSupportDirectory()
            .deletingLastPathComponent()
            .appendingPathComponent("Google", isDirectory: true)
            .appendingPathComponent("Chrome", isDirectory: true)
        return chromeRoot
            .appendingPathComponent(
                "NativeMessagingHosts",
                isDirectory: true
            )
            .appendingPathComponent("\(Self.nativeHostName).json")
    }
}
