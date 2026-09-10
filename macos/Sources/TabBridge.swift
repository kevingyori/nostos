import AppKit
import Darwin
import Foundation
import ImageIO

struct TabPreviewImage {
    let tabId: Int
    let capturedAt: Double
    let image: NSImage
}

struct TabFaviconImage {
    let tabId: Int
    let pageUrl: String
    let image: NSImage
}

final class TabBridge {
    private static let previewMaxPixelSize = 404
    private static let faviconMaxPixelSize = 64

    enum BridgeError: LocalizedError {
        case alreadyRunning
        case pathTooLong
        case systemCall(String, Int32)

        var errorDescription: String? {
            switch self {
            case .alreadyRunning:
                return "Another Nostos switcher is already running."
            case .pathTooLong:
                return "The Nostos socket path is too long."
            case let .systemCall(name, code):
                return "\(name) failed: \(String(cString: strerror(code)))"
            }
        }
    }

    private final class Client {
        let source: DispatchSourceRead
        var buffer = Data()
        var latestSnapshot: TabsSnapshot?
        var updateSequence = 0
        var isTool = false

        init(source: DispatchSourceRead) {
            self.source = source
        }
    }

    var onSnapshot: ((TabsSnapshot) -> Void)?
    var onPreview: ((TabPreviewImage) -> Void)?
    var onFavicon: ((TabFaviconImage) -> Void)?
    var onConnectionChanged: ((Bool) -> Void)?

    private let socketPath: String
    private let queue = DispatchQueue(label: "com.nostos.switcher.bridge")
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()
    private var readBuffer = [UInt8](repeating: 0, count: 64 * 1024)
    private var listenerDescriptor: Int32 = -1
    private var listenerSource: DispatchSourceRead?
    private var clients: [Int32: Client] = [:]
    private var sourceClientDescriptor: Int32?
    private var updateSequence = 0

    init(
        socketPath: String = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".nostos-switcher-swift.sock").path
    ) {
        self.socketPath = socketPath
    }

    func start() throws {
        try removeStaleSocket()

        let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else {
            throw BridgeError.systemCall("socket", errno)
        }
        listenerDescriptor = descriptor

        do {
            var address = try socketAddress()
            let bindResult = withUnsafePointer(to: &address) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(
                        descriptor,
                        $0,
                        socklen_t(MemoryLayout<sockaddr_un>.size)
                    )
                }
            }
            guard bindResult == 0 else {
                throw BridgeError.systemCall("bind", errno)
            }
            guard chmod(socketPath, S_IRUSR | S_IWUSR) == 0 else {
                throw BridgeError.systemCall("chmod", errno)
            }
            guard Darwin.listen(descriptor, 8) == 0 else {
                throw BridgeError.systemCall("listen", errno)
            }

            let source = DispatchSource.makeReadSource(
                fileDescriptor: descriptor,
                queue: queue
            )
            source.setEventHandler { [weak self] in
                self?.acceptClient()
            }
            source.setCancelHandler {
                Darwin.close(descriptor)
            }
            listenerSource = source
            source.resume()
        } catch {
            Darwin.close(descriptor)
            listenerDescriptor = -1
            unlink(socketPath)
            throw error
        }
    }

    func activate(tabId: Int) {
        queue.async { [weak self] in
            guard let self,
                  let descriptor = self.sourceClientDescriptor,
                  self.clients[descriptor] != nil else {
                return
            }
            self.sendActivate(tabId: tabId, to: descriptor)
        }
    }

    func stop() {
        queue.sync {
            listenerSource?.cancel()
            listenerSource = nil
            listenerDescriptor = -1
            for descriptor in clients.keys {
                clients[descriptor]?.source.cancel()
            }
            clients.removeAll()
            sourceClientDescriptor = nil
            unlink(socketPath)
        }
    }

    private func removeStaleSocket() throws {
        guard FileManager.default.fileExists(atPath: socketPath) else {
            return
        }

        let probe = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard probe >= 0 else {
            throw BridgeError.systemCall("socket", errno)
        }
        defer { Darwin.close(probe) }

        var address = try socketAddress()
        let result = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(
                    probe,
                    $0,
                    socklen_t(MemoryLayout<sockaddr_un>.size)
                )
            }
        }
        if result == 0 {
            throw BridgeError.alreadyRunning
        }
        guard errno == ECONNREFUSED || errno == ENOENT else {
            throw BridgeError.systemCall("connect", errno)
        }
        guard unlink(socketPath) == 0 || errno == ENOENT else {
            throw BridgeError.systemCall("unlink", errno)
        }
    }

    private func socketAddress() throws -> sockaddr_un {
        var address = sockaddr_un()
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)

        let pathBytes = Array(socketPath.utf8CString)
        let pathCapacity = MemoryLayout.size(ofValue: address.sun_path)
        guard pathBytes.count <= pathCapacity else {
            throw BridgeError.pathTooLong
        }

        withUnsafeMutableBytes(of: &address.sun_path) { destination in
            pathBytes.withUnsafeBytes { source in
                destination.copyBytes(from: source)
            }
        }
        return address
    }

    private func acceptClient() {
        let descriptor = Darwin.accept(listenerDescriptor, nil, nil)
        guard descriptor >= 0 else {
            return
        }

        var noSignal: Int32 = 1
        setsockopt(
            descriptor,
            SOL_SOCKET,
            SO_NOSIGPIPE,
            &noSignal,
            socklen_t(MemoryLayout<Int32>.size)
        )

        let source = DispatchSource.makeReadSource(
            fileDescriptor: descriptor,
            queue: queue
        )
        source.setEventHandler { [weak self] in
            self?.readClient(descriptor)
        }
        source.setCancelHandler {
            Darwin.close(descriptor)
        }
        clients[descriptor] = Client(source: source)
        source.resume()
    }

    private func readClient(_ descriptor: Int32) {
        let byteCount = Darwin.read(
            descriptor,
            &readBuffer,
            readBuffer.count
        )
        if byteCount == 0 {
            disconnectClient(descriptor)
            return
        }
        guard byteCount > 0 else {
            if errno != EAGAIN && errno != EINTR {
                disconnectClient(descriptor)
            }
            return
        }

        guard let client = clients[descriptor] else {
            return
        }
        client.buffer.append(contentsOf: readBuffer.prefix(byteCount))

        var consumedThrough = client.buffer.startIndex
        while let newline = client.buffer[consumedThrough...]
            .firstIndex(of: 0x0A) {
            let line = client.buffer[consumedThrough..<newline]
            consumedThrough = client.buffer.index(after: newline)
            guard !line.isEmpty,
                  let message = try? decoder.decode(
                   ClientMessage.self,
                   from: line
                  ) else {
                continue
            }

            switch message {
            case let .snapshot(snapshot):
                updateSequence += 1
                client.latestSnapshot = snapshot
                client.updateSequence = updateSequence
                if sourceClientDescriptor == nil {
                    sourceClientDescriptor = descriptor
                    notifyConnectionChanged(true)
                }
                if sourceClientDescriptor == descriptor {
                    notifySnapshot(snapshot)
                    broadcast(snapshot: snapshot)
                }
            case let .preview(preview):
                guard acceptsImages(from: descriptor),
                      let image = decodePreviewImage(preview.dataUrl) else {
                    continue
                }
                notifyPreview(
                    TabPreviewImage(
                        tabId: preview.tabId,
                        capturedAt: preview.capturedAt,
                        image: image
                    )
                )
            case let .favicon(favicon):
                guard acceptsImages(from: descriptor),
                      let image = decodeDataUrlImage(
                        favicon.dataUrl,
                        maxPixelSize: Self.faviconMaxPixelSize
                      ) else {
                    continue
                }
                notifyFavicon(
                    TabFaviconImage(
                        tabId: favicon.tabId,
                        pageUrl: favicon.pageUrl,
                        image: image
                    )
                )
            case .cliHello:
                client.isTool = true
                if let snapshot = latestSourceSnapshot() {
                    send(snapshot: snapshot, to: descriptor)
                }
            case let .activateTab(request):
                if let source = sourceClientDescriptor,
                   clients[source] != nil {
                    sendActivate(tabId: request.tabId, to: source)
                } else {
                    send(
                        activationResult: ActivationResult(
                            tabId: request.tabId,
                            ok: false,
                            error: "Chrome is not connected."
                        ),
                        to: descriptor
                    )
                }
            case let .activationResult(result):
                broadcast(activationResult: result)
            case .ignored:
                continue
            }
        }
        if consumedThrough != client.buffer.startIndex {
            client.buffer.removeSubrange(
                client.buffer.startIndex..<consumedThrough
            )
        }
    }

    // A reconnecting native host resends cached previews and favicons
    // before its first snapshot, so images may legitimately arrive from a
    // client that has not been claimed as the source yet.
    private func acceptsImages(from descriptor: Int32) -> Bool {
        sourceClientDescriptor == nil || sourceClientDescriptor == descriptor
    }

    private func disconnectClient(_ descriptor: Int32) {
        clients[descriptor]?.source.cancel()
        clients.removeValue(forKey: descriptor)

        guard sourceClientDescriptor == descriptor else {
            return
        }

        let replacement = clients.lazy
            .filter { $0.value.latestSnapshot != nil }
            .max { $0.value.updateSequence < $1.value.updateSequence }
        sourceClientDescriptor = replacement?.key
        if let snapshot = replacement?.value.latestSnapshot {
            notifySnapshot(snapshot)
        } else {
            notifyConnectionChanged(false)
        }
    }

    private func latestSourceSnapshot() -> TabsSnapshot? {
        guard let descriptor = sourceClientDescriptor else {
            return nil
        }
        return clients[descriptor]?.latestSnapshot
    }

    private func sendActivate(tabId: Int, to descriptor: Int32) {
        write(ActivateTab(tabId: tabId), to: descriptor)
    }

    private func send(snapshot: TabsSnapshot, to descriptor: Int32) {
        write(snapshot, to: descriptor)
    }

    private func send(
        activationResult: ActivationResult,
        to descriptor: Int32
    ) {
        write(activationResult, to: descriptor)
    }

    private func broadcast(snapshot: TabsSnapshot) {
        for descriptor in toolClientDescriptors() {
            send(snapshot: snapshot, to: descriptor)
        }
    }

    private func broadcast(activationResult: ActivationResult) {
        for descriptor in toolClientDescriptors() {
            send(activationResult: activationResult, to: descriptor)
        }
    }

    private func toolClientDescriptors() -> [Int32] {
        clients.compactMap { descriptor, client in
            client.isTool ? descriptor : nil
        }
    }

    private func write<Message: Encodable>(
        _ message: Message,
        to descriptor: Int32
    ) {
        do {
            var payload = try encoder.encode(message)
            payload.append(0x0A)
            try write(payload, to: descriptor)
        } catch {
            disconnectClient(descriptor)
        }
    }

    private func write(_ data: Data, to descriptor: Int32) throws {
        try data.withUnsafeBytes { rawBuffer in
            guard let baseAddress = rawBuffer.baseAddress else {
                return
            }

            var bytesWritten = 0
            while bytesWritten < data.count {
                let result = Darwin.write(
                    descriptor,
                    baseAddress.advanced(by: bytesWritten),
                    data.count - bytesWritten
                )
                guard result > 0 else {
                    throw BridgeError.systemCall("write", errno)
                }
                bytesWritten += result
            }
        }
    }

    private func notifySnapshot(_ snapshot: TabsSnapshot) {
        DispatchQueue.main.async { [weak self] in
            self?.onSnapshot?(snapshot)
        }
    }

    private func notifyPreview(_ preview: TabPreviewImage) {
        DispatchQueue.main.async { [weak self] in
            self?.onPreview?(preview)
        }
    }

    private func notifyFavicon(_ favicon: TabFaviconImage) {
        DispatchQueue.main.async { [weak self] in
            self?.onFavicon?(favicon)
        }
    }

    private func notifyConnectionChanged(_ connected: Bool) {
        DispatchQueue.main.async { [weak self] in
            self?.onConnectionChanged?(connected)
        }
    }

    private enum ClientMessage: Decodable {
        case snapshot(TabsSnapshot)
        case preview(TabPreview)
        case favicon(TabFavicon)
        case cliHello
        case activateTab(ActivateTab)
        case activationResult(ActivationResult)
        case ignored

        private enum CodingKeys: String, CodingKey {
            case type
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            switch try container.decode(String.self, forKey: .type) {
            case "tabs-snapshot":
                self = .snapshot(try TabsSnapshot(from: decoder))
            case "tab-preview":
                self = .preview(try TabPreview(from: decoder))
            case "tab-favicon":
                self = .favicon(try TabFavicon(from: decoder))
            case "cli-hello":
                self = .cliHello
            case "activate-tab":
                self = .activateTab(try ActivateTab(from: decoder))
            case "activation-result":
                self = .activationResult(
                    try ActivationResult(from: decoder)
                )
            default:
                self = .ignored
            }
        }
    }

    private func decodePreviewImage(_ dataUrl: String) -> NSImage? {
        decodeDataUrlImage(
            dataUrl,
            maxPixelSize: Self.previewMaxPixelSize
        )
    }

    private func decodeDataUrlImage(
        _ dataUrl: String,
        maxPixelSize: Int
    ) -> NSImage? {
        guard let commaIndex = dataUrl.firstIndex(of: ",") else {
            return nil
        }
        let encodedData = dataUrl[dataUrl.index(after: commaIndex)...]
        guard let data = Data(
            base64Encoded: String(encodedData),
            options: .ignoreUnknownCharacters
        ),
        let imageSource = CGImageSourceCreateWithData(
            data as CFData,
            nil
        ),
        let image = CGImageSourceCreateThumbnailAtIndex(
            imageSource,
            0,
            [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                kCGImageSourceShouldCacheImmediately: true
            ] as CFDictionary
        ) else {
            return nil
        }
        return NSImage(
            cgImage: image,
            size: NSSize(width: image.width, height: image.height)
        )
    }
}
