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

    private struct PendingCommand {
        let originDescriptor: Int32?
        let originRequestId: String?
        let command: String
        let sourceId: String
        let tabId: Int
    }

    private final class Client {
        let source: DispatchSourceRead
        var writeSource: DispatchSourceWrite?
        var buffer = Data()
        var pendingWrite: (data: Data, offset: Int)?
        let queue = BoundedLineQueue()
        var latestSnapshot: TabsSnapshot?
        var updateSequence = 0
        var isConsumer = false
        var isProducer = false
        var isLegacy = false
        var version: Int?
        var receive = Set<String>()
        var sourceId: String?
        var profileId: String?
        var revision = 0
        var pendingCommandCount = 0
        var closeAfterFlush = false

        init(source: DispatchSourceRead) {
            self.source = source
        }
    }

    private enum WriteOutcome {
        case written(Int)
        case wouldBlock
        case failed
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
    private var pendingRequests: [String: PendingCommand] = [:]
    private var pendingBySource: [String: Int] = [:]
    private var lastRevisions: [String: Int] = [:]
    private var latestPreviews: [Int: TabPreview] = [:]
    private var latestFavicons: [Int: TabFavicon] = [:]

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
            self?.dispatchActivation(tabId: tabId)
        }
    }

    func stop() {
        queue.sync {
            listenerSource?.cancel()
            listenerSource = nil
            listenerDescriptor = -1
            for descriptor in clients.keys {
                clients[descriptor]?.writeSource?.cancel()
                clients[descriptor]?.source.cancel()
            }
            clients.removeAll()
            pendingRequests.removeAll()
            pendingBySource.removeAll()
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
        let flags = fcntl(descriptor, F_GETFL, 0)
        if flags >= 0 {
            _ = fcntl(descriptor, F_SETFL, flags | O_NONBLOCK)
        }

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
            if errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR {
                disconnectClient(descriptor)
            }
            return
        }

        guard let client = clients[descriptor] else {
            return
        }
        client.buffer.append(contentsOf: readBuffer.prefix(byteCount))
        if client.buffer.count > ProtocolVersion.maxLineBytes {
            disconnectClient(descriptor)
            return
        }

        var consumedThrough = client.buffer.startIndex
        while let newline = client.buffer[consumedThrough...]
            .firstIndex(of: 0x0A) {
            let line = client.buffer[consumedThrough..<newline]
            consumedThrough = client.buffer.index(after: newline)
            guard !line.isEmpty,
                  line.count <= ProtocolVersion.maxLineBytes else {
                continue
            }
            guard let message = try? decoder.decode(
                ClientMessage.self,
                from: line
            ) else {
                continue
            }

            switch message {
            case let .hello(hello):
                handleHello(descriptor, hello)
            case let .snapshot(snapshot):
                handleSnapshot(descriptor, snapshot)
            case let .preview(preview):
                handlePreview(descriptor, preview)
            case let .favicon(favicon):
                handleFavicon(descriptor, favicon)
            case .cliHello:
                client.isConsumer = true
                client.isLegacy = true
                client.receive = ["tabs-snapshot"]
                replayState(to: descriptor)
            case let .activateTab(request):
                handleActivateTab(descriptor, request)
            case let .commandResult(result):
                completeCommand(result)
            case let .activationResult(result):
                completeLegacyActivation(descriptor, result)
            case .helloResult, .ignored:
                continue
            }
        }
        if consumedThrough != client.buffer.startIndex {
            client.buffer.removeSubrange(
                client.buffer.startIndex..<consumedThrough
            )
        }
    }

    private func handleHello(_ descriptor: Int32, _ hello: HelloMessage) {
        guard let client = clients[descriptor],
              !client.isConsumer,
              !client.isProducer else {
            return
        }
        guard let version = negotiateProtocolVersion(hello.protocolRange) else {
            let failure = ProtocolFailure(
                code: "protocol-version-mismatch",
                message: "Nostos supports protocol \(ProtocolVersion.hubMin)-\(ProtocolVersion.hubMax); the client offered \(hello.protocolRange.min)-\(hello.protocolRange.max).",
                retryable: false
            )
            send(
                HelloResultMessage.failure(failure),
                to: descriptor,
                urgent: true
            )
            client.closeAfterFlush = true
            flushClient(descriptor)
            return
        }

        client.version = version
        if hello.role == "producer" {
            guard let source = hello.source, !source.sourceId.isEmpty else {
                send(
                    HelloResultMessage.failure(
                        ProtocolFailure.invalidMessage(
                            "A producer hello needs a source.sourceId."
                        )
                    ),
                    to: descriptor,
                    urgent: true
                )
                client.closeAfterFlush = true
                flushClient(descriptor)
                return
            }
            client.isProducer = true
            client.isLegacy = version == ProtocolVersion.legacy
            client.sourceId = source.sourceId
            client.profileId = source.profileId
            lastRevisions[source.sourceId] = 0
        } else {
            client.isConsumer = true
            client.receive = Set(hello.receive ?? ["tabs-snapshot"])
        }
        send(
            HelloResultMessage.success(version),
            to: descriptor,
            urgent: true
        )
        if client.isConsumer {
            replayState(to: descriptor)
        }
    }

    private func handleSnapshot(_ descriptor: Int32, _ raw: TabsSnapshot) {
        guard let client = clients[descriptor] else {
            return
        }
        guard ensureProducer(client, descriptor: descriptor) else {
            return
        }
        var snapshot = raw
        guard let sourceId = client.sourceId else {
            return
        }
        if let incoming = snapshot.sourceId, incoming != sourceId {
            return
        }
        snapshot.sourceId = sourceId
        snapshot.profileId = client.profileId
        if let revision = snapshot.revision {
            guard revision > (lastRevisions[sourceId] ?? 0) else {
                return
            }
            client.revision = revision
        } else {
            client.revision += 1
            snapshot.revision = client.revision
        }
        lastRevisions[sourceId] = client.revision

        updateSequence += 1
        client.latestSnapshot = snapshot
        client.updateSequence = updateSequence
        if sourceClientDescriptor == nil {
            sourceClientDescriptor = descriptor
            notifyConnectionChanged(true)
        }
        if sourceClientDescriptor == descriptor {
            notifySnapshot(snapshot)
            trimImageCaches(for: snapshot)
            broadcast(snapshot: snapshot)
        }
    }

    private func handlePreview(_ descriptor: Int32, _ preview: TabPreview) {
        guard let client = clients[descriptor],
              acceptsImages(from: descriptor),
              ensureProducer(client, descriptor: descriptor),
              let previewImage = decodePreviewImage(preview.dataUrl) else {
            return
        }
        latestPreviews[preview.tabId] = preview
        notifyPreview(
            TabPreviewImage(
                tabId: preview.tabId,
                capturedAt: preview.capturedAt,
                image: previewImage
            )
        )
        broadcast(preview: preview)
    }

    private func handleFavicon(_ descriptor: Int32, _ favicon: TabFavicon) {
        guard let client = clients[descriptor],
              acceptsImages(from: descriptor),
              ensureProducer(client, descriptor: descriptor),
              let faviconImage = decodeDataUrlImage(
                favicon.dataUrl,
                maxPixelSize: Self.faviconMaxPixelSize
              ) else {
            return
        }
        latestFavicons[favicon.tabId] = favicon
        notifyFavicon(
            TabFaviconImage(
                tabId: favicon.tabId,
                pageUrl: favicon.pageUrl,
                image: faviconImage
            )
        )
        broadcast(favicon: favicon)
    }

    /// A client that sends producer messages without a hello is a version 0
    /// producer. The app assigns its source identity.
    private func ensureProducer(
        _ client: Client,
        descriptor: Int32
    ) -> Bool {
        if client.isProducer {
            return true
        }
        guard !client.isConsumer else {
            return false
        }
        client.isProducer = true
        client.isLegacy = true
        client.version = ProtocolVersion.legacy
        let sourceId = UUID().uuidString
        client.sourceId = sourceId
        lastRevisions[sourceId] = 0
        return true
    }

    // A reconnecting native host resends cached previews and favicons
    // before its first snapshot, so images may legitimately arrive from a
    // client that has not been claimed as the source yet.
    private func acceptsImages(from descriptor: Int32) -> Bool {
        sourceClientDescriptor == nil || sourceClientDescriptor == descriptor
    }

    private func handleActivateTab(
        _ descriptor: Int32,
        _ request: ActivateTab
    ) {
        guard let client = clients[descriptor] else {
            return
        }
        if !client.isConsumer && !client.isProducer {
            client.isConsumer = true
            client.isLegacy = true
            client.receive = ["tabs-snapshot"]
        }

        if let originRequestId = request.requestId {
            if pendingRequests[originRequestId] != nil {
                reply(
                    to: descriptor,
                    request: request,
                    failure: ProtocolFailure.invalidMessage(
                        "requestId \(originRequestId) is already in flight."
                    )
                )
                return
            }
            if client.pendingCommandCount >= ProtocolVersion.maxInFlightCommands {
                reply(
                    to: descriptor,
                    request: request,
                    failure: ProtocolFailure.tooManyCommands()
                )
                return
            }
        }

        guard let sourceDescriptor = sourceClientDescriptor,
              let source = clients[sourceDescriptor],
              let sourceId = source.sourceId else {
            reply(
                to: descriptor,
                request: request,
                failure: ProtocolFailure.sourceDisconnected(
                    "Chrome is not connected."
                )
            )
            return
        }
        if let requestedSourceId = request.sourceId,
           requestedSourceId != sourceId {
            reply(
                to: descriptor,
                request: request,
                failure: ProtocolFailure.sourceDisconnected(
                    "Source \(requestedSourceId) is no longer connected."
                )
            )
            return
        }
        if (pendingBySource[sourceId] ?? 0)
            >= ProtocolVersion.maxInFlightCommands {
            reply(
                to: descriptor,
                request: request,
                failure: ProtocolFailure.tooManyCommands()
            )
            return
        }

        dispatch(
            tabId: request.tabId,
            origin: client,
            originDescriptor: descriptor,
            originRequestId: request.requestId,
            source: source,
            sourceDescriptor: sourceDescriptor,
            sourceId: sourceId
        )
    }

    private func dispatchActivation(tabId: Int) {
        guard let sourceDescriptor = sourceClientDescriptor,
              let source = clients[sourceDescriptor],
              let sourceId = source.sourceId,
              (pendingBySource[sourceId] ?? 0)
                < ProtocolVersion.maxInFlightCommands else {
            return
        }
        dispatch(
            tabId: tabId,
            origin: nil,
            originDescriptor: nil,
            originRequestId: nil,
            source: source,
            sourceDescriptor: sourceDescriptor,
            sourceId: sourceId
        )
    }

    private func dispatch(
        tabId: Int,
        origin: Client?,
        originDescriptor: Int32?,
        originRequestId: String?,
        source: Client,
        sourceDescriptor: Int32,
        sourceId: String
    ) {
        let requestId = originRequestId ?? UUID().uuidString
        pendingRequests[requestId] = PendingCommand(
            originDescriptor: originDescriptor,
            originRequestId: originRequestId,
            command: "activate-tab",
            sourceId: sourceId,
            tabId: tabId
        )
        pendingBySource[sourceId, default: 0] += 1
        if origin != nil {
            origin?.pendingCommandCount += 1
        }

        if source.isLegacy {
            send(
                ActivateTab(tabId: tabId),
                to: sourceDescriptor,
                urgent: true
            )
        } else {
            send(
                ActivateTab(
                    tabId: tabId,
                    requestId: requestId,
                    sourceId: sourceId
                ),
                to: sourceDescriptor,
                urgent: true
            )
        }
    }

    private func completeCommand(_ result: CommandResult) {
        guard let pending = takePending(result.requestId) else {
            return
        }
        guard let originDescriptor = pending.originDescriptor,
              let origin = clients[originDescriptor] else {
            return
        }
        origin.pendingCommandCount = max(0, origin.pendingCommandCount - 1)
        if let originRequestId = pending.originRequestId {
            send(
                CommandResult(
                    requestId: originRequestId,
                    command: result.command,
                    sourceId: pending.sourceId,
                    ok: result.ok,
                    result: result.result,
                    error: result.error
                ),
                to: originDescriptor,
                urgent: true
            )
        } else {
            send(
                ActivationResult(
                    tabId: pending.tabId,
                    ok: result.ok,
                    error: result.ok ? nil : result.error?.message
                ),
                to: originDescriptor,
                urgent: true
            )
        }
    }

    private func completeLegacyActivation(
        _ descriptor: Int32,
        _ result: ActivationResult
    ) {
        guard let source = clients[descriptor], source.isProducer else {
            return
        }
        let matching = pendingRequests.filter { _, pending in
            pending.sourceId == source.sourceId
                && pending.tabId == result.tabId
        }
        for (requestId, _) in matching {
            guard let pending = takePending(requestId) else {
                continue
            }
            guard let originDescriptor = pending.originDescriptor,
                  let origin = clients[originDescriptor] else {
                continue
            }
            origin.pendingCommandCount = max(0, origin.pendingCommandCount - 1)
            if pending.originRequestId == nil {
                send(
                    ActivationResult(
                        tabId: result.tabId,
                        ok: result.ok,
                        error: result.error
                    ),
                    to: originDescriptor,
                    urgent: true
                )
                continue
            }
            let failure: ProtocolFailure? = result.ok
                ? nil
                : legacyFailure(result.error)
            send(
                CommandResult(
                    requestId: pending.originRequestId ?? requestId,
                    command: pending.command,
                    sourceId: pending.sourceId,
                    ok: result.ok,
                    result: result.ok ? .object([:]) : nil,
                    error: failure
                ),
                to: originDescriptor,
                urgent: true
            )
        }
    }

    private func legacyFailure(_ message: String?) -> ProtocolFailure {
        let text = message ?? "Chrome could not switch the tab."
        if text.contains("No tab") {
            return ProtocolFailure.tabNotFound(text)
        }
        if text.contains("Chrome is not connected") {
            return ProtocolFailure.sourceDisconnected(text)
        }
        return ProtocolFailure(
            code: "command-failed",
            message: text,
            retryable: false
        )
    }

    @discardableResult
    private func takePending(_ requestId: String) -> PendingCommand? {
        guard let pending = pendingRequests.removeValue(forKey: requestId) else {
            return nil
        }
        if let count = pendingBySource[pending.sourceId] {
            pendingBySource[pending.sourceId] = max(0, count - 1)
        }
        return pending
    }

    private func reply(
        to descriptor: Int32,
        request: ActivateTab,
        failure: ProtocolFailure
    ) {
        if request.requestId == nil {
            send(
                ActivationResult(
                    tabId: request.tabId,
                    ok: false,
                    error: failure.message
                ),
                to: descriptor,
                urgent: true
            )
        } else {
            send(
                CommandResult(
                    requestId: request.requestId ?? "",
                    command: "activate-tab",
                    sourceId: request.sourceId ?? "",
                    ok: false,
                    error: failure
                ),
                to: descriptor,
                urgent: true
            )
        }
    }

    private func disconnectClient(_ descriptor: Int32) {
        guard let client = clients[descriptor] else {
            return
        }
        clients.removeValue(forKey: descriptor)
        client.writeSource?.cancel()
        client.source.cancel()

        for (requestId, pending) in Array(pendingRequests)
        where pending.originDescriptor == descriptor {
            pendingRequests.removeValue(forKey: requestId)
            if let count = pendingBySource[pending.sourceId] {
                pendingBySource[pending.sourceId] = max(0, count - 1)
            }
        }

        guard client.isProducer, let sourceId = client.sourceId else {
            return
        }

        for (requestId, pending) in Array(pendingRequests)
        where pending.sourceId == sourceId {
            guard let originDescriptor = pending.originDescriptor,
                  let origin = clients[originDescriptor] else {
                pendingRequests.removeValue(forKey: requestId)
                continue
            }
            origin.pendingCommandCount = max(0, origin.pendingCommandCount - 1)
            let failure = ProtocolFailure.outcomeUnknown(
                "The command was sent but the tab source disconnected before it answered."
            )
            if pending.originRequestId == nil {
                send(
                    ActivationResult(
                        tabId: pending.tabId,
                        ok: false,
                        error: failure.message
                    ),
                    to: originDescriptor,
                    urgent: true
                )
            } else {
                send(
                    CommandResult(
                        requestId: pending.originRequestId ?? requestId,
                        command: pending.command,
                        sourceId: pending.sourceId,
                        ok: false,
                        error: failure
                    ),
                    to: originDescriptor,
                    urgent: true
                )
            }
            pendingRequests.removeValue(forKey: requestId)
            pendingBySource[sourceId] = max(
                0,
                (pendingBySource[sourceId] ?? 1) - 1
            )
        }
        pendingBySource.removeValue(forKey: sourceId)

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

    private func replayState(to descriptor: Int32) {
        guard let client = clients[descriptor] else {
            return
        }
        if client.receive.contains("tabs-snapshot"),
           let snapshot = latestSourceSnapshot() {
            send(
                snapshot,
                to: descriptor,
                urgent: false,
                coalesceKey: "snapshot"
            )
        }
        if client.receive.contains("tab-preview") {
            for preview in latestPreviews.values {
                send(
                    preview,
                    to: descriptor,
                    urgent: false,
                    coalesceKey: "preview:\(preview.tabId)"
                )
            }
        }
        if client.receive.contains("tab-favicon") {
            for favicon in latestFavicons.values {
                send(
                    favicon,
                    to: descriptor,
                    urgent: false,
                    coalesceKey: "favicon:\(favicon.tabId)"
                )
            }
        }
    }

    private func broadcast(snapshot: TabsSnapshot) {
        for (descriptor, client) in clients
        where client.isConsumer && client.receive.contains("tabs-snapshot") {
            send(
                snapshot,
                to: descriptor,
                urgent: false,
                coalesceKey: "snapshot"
            )
        }
    }

    private func broadcast(preview: TabPreview) {
        for (descriptor, client) in clients
        where client.isConsumer && client.receive.contains("tab-preview") {
            send(
                preview,
                to: descriptor,
                urgent: false,
                coalesceKey: "preview:\(preview.tabId)"
            )
        }
    }

    private func broadcast(favicon: TabFavicon) {
        for (descriptor, client) in clients
        where client.isConsumer && client.receive.contains("tab-favicon") {
            send(
                favicon,
                to: descriptor,
                urgent: false,
                coalesceKey: "favicon:\(favicon.tabId)"
            )
        }
    }

    private func trimImageCaches(for snapshot: TabsSnapshot) {
        let previewIds = Set(
            snapshot.tabs
                .filter { $0.previewCapturedAt != nil }
                .map(\.id)
        )
        for tabId in latestPreviews.keys where !previewIds.contains(tabId) {
            latestPreviews.removeValue(forKey: tabId)
        }
        let currentURLs = Dictionary(
            uniqueKeysWithValues: snapshot.tabs.map { ($0.id, $0.url) }
        )
        for (tabId, favicon) in latestFavicons
        where currentURLs[tabId] != favicon.pageUrl {
            latestFavicons.removeValue(forKey: tabId)
        }
    }

    private func send<Message: Encodable>(
        _ message: Message,
        to descriptor: Int32,
        urgent: Bool = false,
        coalesceKey: String? = nil
    ) {
        guard let client = clients[descriptor] else {
            return
        }
        do {
            var payload = try encoder.encode(message)
            payload.append(0x0A)
            guard client.queue.enqueue(
                payload,
                urgent: urgent,
                coalesceKey: coalesceKey
            ) else {
                disconnectClient(descriptor)
                return
            }
            ensureWriteSource(descriptor, client)
            flushClient(descriptor)
        } catch {
            disconnectClient(descriptor)
        }
    }

    private func ensureWriteSource(_ descriptor: Int32, _ client: Client) {
        guard client.writeSource == nil else {
            return
        }
        let source = DispatchSource.makeWriteSource(
            fileDescriptor: descriptor,
            queue: queue
        )
        source.setEventHandler { [weak self] in
            self?.flushClient(descriptor)
        }
        client.writeSource = source
        source.resume()
    }

    private func flushClient(_ descriptor: Int32) {
        guard let client = clients[descriptor] else {
            return
        }
        while true {
            if let pending = client.pendingWrite {
                switch writeSome(descriptor, pending.data, offset: pending.offset) {
                case let .written(count):
                    let offset = pending.offset + count
                    if offset >= pending.data.count {
                        client.pendingWrite = nil
                    } else {
                        client.pendingWrite = (pending.data, offset)
                    }
                case .wouldBlock:
                    return
                case .failed:
                    disconnectClient(descriptor)
                    return
                }
                continue
            }

            guard let line = client.queue.dequeue() else {
                client.writeSource?.cancel()
                client.writeSource = nil
                if client.closeAfterFlush {
                    disconnectClient(descriptor)
                }
                return
            }
            client.pendingWrite = (line, 0)
        }
    }

    private func writeSome(
        _ descriptor: Int32,
        _ data: Data,
        offset: Int
    ) -> WriteOutcome {
        let result = data.withUnsafeBytes { rawBuffer -> Int in
            guard let baseAddress = rawBuffer.baseAddress else {
                return 0
            }
            return Darwin.write(
                descriptor,
                baseAddress.advanced(by: offset),
                data.count - offset
            )
        }
        if result > 0 {
            return .written(result)
        }
        if result == 0 {
            return .failed
        }
        if errno == EAGAIN || errno == EWOULDBLOCK {
            return .wouldBlock
        }
        if errno == EINTR {
            return .written(0)
        }
        return .failed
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
        case hello(HelloMessage)
        case helloResult(HelloResultMessage)
        case cliHello
        case snapshot(TabsSnapshot)
        case preview(TabPreview)
        case favicon(TabFavicon)
        case activateTab(ActivateTab)
        case commandResult(CommandResult)
        case activationResult(ActivationResult)
        case ignored

        private enum CodingKeys: String, CodingKey {
            case type
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            switch try container.decode(String.self, forKey: .type) {
            case "hello":
                self = .hello(try HelloMessage(from: decoder))
            case "hello-result":
                self = .helloResult(try HelloResultMessage(from: decoder))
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
            case "command-result":
                self = .commandResult(try CommandResult(from: decoder))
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
