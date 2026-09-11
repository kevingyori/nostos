import Darwin
import Foundation

private let maxChromeMessageBytes = 64 * 1024 * 1024
private let maxHostMessageBytes = 1024 * 1024
private let maxLineBytes = 8 * 1024 * 1024
private let maxQueueBytes = 16 * 1024 * 1024
private let protocolVersion = 1
private let maxInFlightCommands = 64
private let hostVersion =
    (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
    ?? "4.6.0"
private let socketPath = ProcessInfo.processInfo.environment[
    "NOSTOS_SOCKET_PATH"
] ?? FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".nostos-switcher-swift.sock").path
private let automaticLaunchMarker = FileManager.default
    .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("Nostos", isDirectory: true)
    .appendingPathComponent("Disable Automatic Launch")

private enum NativeHostError: LocalizedError {
    case appBundleNotFound
    case appLaunchFailed(Int32)
    case automaticLaunchDisabled
    case connectionTimedOut
    case invalidMessageLength(Int)
    case pathTooLong
    case protocolViolation(String)
    case queueOverflow
    case systemCall(String, Int32)

    var errorDescription: String? {
        switch self {
        case .appBundleNotFound:
            return "Nostos.app could not be located."
        case let .appLaunchFailed(status):
            return "Nostos.app could not be launched (status \(status))."
        case .automaticLaunchDisabled:
            return "Nostos automatic launch is disabled until the app is opened."
        case .connectionTimedOut:
            return "The Nostos app did not open its messaging socket."
        case let .invalidMessageLength(length):
            return "Message length \(length) is outside the allowed range."
        case .pathTooLong:
            return "The Nostos socket path is too long."
        case let .protocolViolation(message):
            return message
        case .queueOverflow:
            return "The Nostos native host output queue overflowed."
        case let .systemCall(name, code):
            return "\(name) failed: \(String(cString: strerror(code)))"
        }
    }
}

/// A bounded output queue with two priority classes and coalescing.
/// Commands, results, and handshakes leave before snapshots and images, and
/// replaceable state coalesces by key so it never queues up behind itself.
private final class OutputQueue {
    private final class Item {
        let payload: Data
        let coalesceKey: String?
        var stale = false

        init(payload: Data, coalesceKey: String?) {
            self.payload = payload
            self.coalesceKey = coalesceKey
        }
    }

    private var urgent: [Item] = []
    private var normal: [Item] = []
    private var keyed: [String: Item] = [:]
    private(set) var bytes = 0

    var isEmpty: Bool {
        urgent.isEmpty && normal.isEmpty
    }

    func enqueue(
        _ payload: Data,
        urgent: Bool,
        coalesceKey: String? = nil
    ) throws {
        if let coalesceKey, let existing = keyed[coalesceKey] {
            existing.stale = true
            bytes -= existing.payload.count
        }
        guard bytes + payload.count <= maxQueueBytes else {
            throw NativeHostError.queueOverflow
        }

        let item = Item(payload: payload, coalesceKey: coalesceKey)
        if urgent {
            self.urgent.append(item)
        } else {
            normal.append(item)
        }
        bytes += payload.count
        if let coalesceKey {
            keyed[coalesceKey] = item
        }
    }

    func dequeue() -> Data? {
        let item = shiftItem(from: &urgent) ?? shiftItem(from: &normal)
        guard let item else {
            return nil
        }
        bytes -= item.payload.count
        if let coalesceKey = item.coalesceKey {
            keyed.removeValue(forKey: coalesceKey)
        }
        return item.payload
    }

    private func shiftItem(from items: inout [Item]) -> Item? {
        while !items.isEmpty {
            let item = items.removeFirst()
            if !item.stale {
                return item
            }
        }
        return nil
    }
}

private final class NativeMessagingBridge {
    private var chromeBuffer = Data()
    private var appBuffer = Data()
    private var socketDescriptor: Int32 = -1
    private var pendingChromeWrite: (data: Data, offset: Int)?
    private var pendingAppWrite: (data: Data, offset: Int)?
    private let toChrome = OutputQueue()
    private let toApp = OutputQueue()
    private var source: [String: Any]?
    private var extensionCommands: [String]?
    private var producerAnnounced = false
    private var extensionHelloSeen = false

    deinit {
        if socketDescriptor >= 0 {
            Darwin.close(socketDescriptor)
        }
    }

    func run() throws {
        socketDescriptor = try connectToApp()
        setNonblocking(socketDescriptor)
        setNonblocking(STDIN_FILENO)
        setNonblocking(STDOUT_FILENO)

        enqueueToChrome(jsonData(["type": "host-ready"]), urgent: true)

        while true {
            try flushToChrome()
            try flushToApp()

            var descriptors = [
                pollfd(
                    fd: STDIN_FILENO,
                    events: Int16(POLLIN),
                    revents: 0
                ),
                pollfd(
                    fd: socketDescriptor,
                    events: Int16(POLLIN),
                    revents: 0
                )
            ]
            if !toChrome.isEmpty || pendingChromeWrite != nil {
                descriptors[0].events |= Int16(POLLOUT)
            }
            if !toApp.isEmpty || pendingAppWrite != nil {
                descriptors[1].events |= Int16(POLLOUT)
            }

            let result = descriptors.withUnsafeMutableBufferPointer {
                Darwin.poll($0.baseAddress, nfds_t($0.count), -1)
            }
            if result < 0 {
                if errno == EINTR {
                    continue
                }
                throw NativeHostError.systemCall("poll", errno)
            }

            let terminalEvents = Int16(POLLERR | POLLHUP | POLLNVAL)
            if descriptors[0].revents & Int16(POLLIN) != 0 {
                guard try readChromeMessages() else {
                    return
                }
            }
            if descriptors[1].revents & Int16(POLLIN) != 0 {
                guard try readAppMessages() else {
                    return
                }
            }
            if descriptors[0].revents & Int16(POLLOUT) != 0 {
                try flushToChrome()
            }
            if descriptors[1].revents & Int16(POLLOUT) != 0 {
                try flushToApp()
            }
            if descriptors[0].revents & terminalEvents != 0
                || descriptors[1].revents & terminalEvents != 0 {
                return
            }
        }
    }

    private func connectToApp() throws -> Int32 {
        var launchedApp = false
        for _ in 0..<40 {
            if let descriptor = try openSocket() {
                return descriptor
            }
            if !launchedApp {
                try launchApp()
                launchedApp = true
            }
            usleep(250_000)
        }
        throw NativeHostError.connectionTimedOut
    }

    private func openSocket() throws -> Int32? {
        let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else {
            throw NativeHostError.systemCall("socket", errno)
        }

        var noSignal: Int32 = 1
        setsockopt(
            descriptor,
            SOL_SOCKET,
            SO_NOSIGPIPE,
            &noSignal,
            socklen_t(MemoryLayout<Int32>.size)
        )

        do {
            var address = try socketAddress()
            let result = withUnsafePointer(to: &address) { pointer in
                pointer.withMemoryRebound(
                    to: sockaddr.self,
                    capacity: 1
                ) {
                    Darwin.connect(
                        descriptor,
                        $0,
                        socklen_t(MemoryLayout<sockaddr_un>.size)
                    )
                }
            }
            if result == 0 {
                return descriptor
            }

            let code = errno
            if code == ENOENT || code == ECONNREFUSED {
                Darwin.close(descriptor)
                return nil
            }
            throw NativeHostError.systemCall("connect", code)
        } catch {
            Darwin.close(descriptor)
            throw error
        }
    }

    private func socketAddress() throws -> sockaddr_un {
        var address = sockaddr_un()
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)

        let pathBytes = Array(socketPath.utf8CString)
        let pathCapacity = MemoryLayout.size(ofValue: address.sun_path)
        guard pathBytes.count <= pathCapacity else {
            throw NativeHostError.pathTooLong
        }
        withUnsafeMutableBytes(of: &address.sun_path) { destination in
            pathBytes.withUnsafeBytes { source in
                destination.copyBytes(from: source)
            }
        }
        return address
    }

    private func launchApp() throws {
        if FileManager.default.fileExists(
            atPath: automaticLaunchMarker.path
        ) {
            throw NativeHostError.automaticLaunchDisabled
        }

        let executable = URL(
            fileURLWithPath: CommandLine.arguments[0]
        ).standardizedFileURL
        let appURL = executable
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        guard appURL.pathExtension == "app" else {
            throw NativeHostError.appBundleNotFound
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = ["-g", appURL.path]
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            throw NativeHostError.appLaunchFailed(process.terminationStatus)
        }
    }

    private func readChromeMessages() throws -> Bool {
        guard let chunk = try readChunk(from: STDIN_FILENO) else {
            return false
        }
        chromeBuffer.append(chunk)

        while chromeBuffer.count >= 4 {
            let length = decodeLength(chromeBuffer.prefix(4))
            guard length <= maxChromeMessageBytes else {
                throw NativeHostError.invalidMessageLength(length)
            }
            guard chromeBuffer.count >= length + 4 else {
                break
            }

            let payload = chromeBuffer.subdata(in: 4..<(length + 4))
            chromeBuffer.removeSubrange(0..<(length + 4))
            try handleChromePayload(payload)
        }
        return true
    }

    private func handleChromePayload(_ payload: Data) throws {
        let object = try? JSONSerialization.jsonObject(with: payload)
            as? [String: Any]
        if let type = object?["type"] as? String, type == "hello" {
            if extensionHelloSeen {
                FileHandle.standardError.write(
                    Data("Nostos native host ignored a second extension hello.\n".utf8)
                )
                return
            }
            try handleExtensionHello(object ?? [:])
            return
        }

        guard source != nil else {
            throw NativeHostError.protocolViolation(
                "The extension sent data before its hello; reload the Nostos extension."
            )
        }
        try forwardToApp(payload, object: object)
    }

    private func handleExtensionHello(_ message: [String: Any]) throws {
        guard let range = message["protocol"] as? [String: Any],
              let minVersion = range["min"] as? Int,
              let maxVersion = range["max"] as? Int else {
            enqueueToChrome(
                jsonData(helloFailure(
                    code: "invalid-message",
                    message: "A producer hello needs a protocol range."
                )),
                urgent: true
            )
            return
        }
        let version = Swift.min(maxVersion, protocolVersion)
        guard version >= Swift.max(minVersion, protocolVersion) else {
            enqueueToChrome(
                jsonData(helloFailure(
                    code: "protocol-version-mismatch",
                    message: "The host supports protocol \(protocolVersion); the extension offered \(minVersion)-\(maxVersion)."
                )),
                urgent: true
            )
            return
        }
        guard let source = message["source"] as? [String: Any],
              let sourceId = source["sourceId"] as? String,
              !sourceId.isEmpty else {
            enqueueToChrome(
                jsonData(helloFailure(
                    code: "invalid-message",
                    message: "A producer hello needs a source.sourceId."
                )),
                urgent: true
            )
            return
        }

        extensionHelloSeen = true
        self.source = source
        extensionCommands = message["commands"] as? [String]
        announceProducer()
        enqueueToChrome(
            jsonData([
                "type": "hello-result",
                "ok": true,
                "version": version,
                "hubVersion": hostVersion,
                "limits": [
                    "maxLineBytes": maxLineBytes,
                    "maxInFlightCommands": maxInFlightCommands
                ]
            ]),
            urgent: true
        )
    }

    private func helloFailure(code: String, message: String) -> [String: Any] {
        [
            "type": "hello-result",
            "ok": false,
            "error": [
                "code": code,
                "message": message,
                "retryable": false
            ]
        ]
    }

    private func announceProducer() {
        guard !producerAnnounced, let source else {
            return
        }
        producerAnnounced = true
        let hello: [String: Any] = [
            "type": "hello",
            "role": "producer",
            "protocol": ["min": protocolVersion, "max": protocolVersion],
            "client": [
                "name": "nostos-native-host",
                "version": hostVersion,
                "instanceId": UUID().uuidString
            ],
            "source": source,
            "publish": ["tabs-snapshot", "tab-preview", "tab-favicon"],
            "commands": extensionCommands ?? [
                "activate-tab",
                "close-tabs",
                "create-group",
                "add-to-group",
                "move-tabs",
                "move-group",
                "ungroup-tabs",
                "update-group",
                "update-tabs"
            ]
        ]
        if let payload = try? JSONSerialization.data(withJSONObject: hello) {
            try? toApp.enqueue(payload, urgent: true)
        }
    }

    private func forwardToApp(
        _ payload: Data,
        object: [String: Any]?
    ) throws {
        let type = object?["type"] as? String
        let coalesced: (Bool, String?)?
        switch type {
        case "tabs-snapshot":
            coalesced = (false, "snapshot")
        case "tab-preview":
            let tabId = object?["tabId"] as? Int ?? -1
            coalesced = (false, "preview:\(tabId)")
        case "tab-favicon":
            let tabId = object?["tabId"] as? Int ?? -1
            coalesced = (false, "favicon:\(tabId)")
        case "command-result":
            coalesced = (true, nil)
        default:
            coalesced = (false, nil)
        }
        try toApp.enqueue(
            payload,
            urgent: coalesced?.0 ?? false,
            coalesceKey: coalesced?.1
        )
    }

    private func readAppMessages() throws -> Bool {
        guard let chunk = try readChunk(from: socketDescriptor) else {
            return false
        }
        appBuffer.append(chunk)

        while let newlineIndex = appBuffer.firstIndex(of: 0x0A) {
            let lineLength = appBuffer.distance(
                from: appBuffer.startIndex,
                to: newlineIndex
            )
            guard lineLength <= maxLineBytes else {
                return false
            }
            let payload = appBuffer.subdata(in: 0..<newlineIndex)
            appBuffer.removeSubrange(0...newlineIndex)
            guard !payload.isEmpty else {
                continue
            }
            let object = try? JSONSerialization.jsonObject(with: payload)
                as? [String: Any]
            if let type = object?["type"] as? String, type == "hello-result" {
                if (object?["ok"] as? Bool) == false {
                    let error = object?["error"] as? [String: Any]
                    let message = error?["message"] as? String
                        ?? "The app rejected the producer hello."
                    FileHandle.standardError.write(
                        Data("Nostos native host: \(message)\n".utf8)
                    )
                }
                continue
            }
            try toChrome.enqueue(payload, urgent: true)
        }
        if appBuffer.count > maxLineBytes {
            return false
        }
        return true
    }

    private func flushToChrome() throws {
        while true {
            if pendingChromeWrite == nil {
                guard let payload = toChrome.dequeue() else {
                    return
                }
                pendingChromeWrite = (try frameNativeMessage(payload), 0)
            }
            guard let pending = pendingChromeWrite else {
                return
            }
            switch writeSome(STDOUT_FILENO, pending.data, offset: pending.offset) {
            case let .written(count):
                let offset = pending.offset + count
                pendingChromeWrite = offset >= pending.data.count
                    ? nil
                    : (pending.data, offset)
            case .wouldBlock:
                return
            case .failed:
                throw NativeHostError.systemCall("write", errno)
            }
        }
    }

    private func flushToApp() throws {
        while true {
            if pendingAppWrite == nil {
                guard let payload = toApp.dequeue() else {
                    return
                }
                var line = payload
                line.append(0x0A)
                pendingAppWrite = (line, 0)
            }
            guard let pending = pendingAppWrite else {
                return
            }
            switch writeSome(
                socketDescriptor,
                pending.data,
                offset: pending.offset
            ) {
            case let .written(count):
                let offset = pending.offset + count
                pendingAppWrite = offset >= pending.data.count
                    ? nil
                    : (pending.data, offset)
            case .wouldBlock:
                return
            case .failed:
                throw NativeHostError.systemCall("write", errno)
            }
        }
    }

    private func enqueueToChrome(_ payload: Data, urgent: Bool) {
        do {
            try toChrome.enqueue(payload, urgent: urgent)
            try flushToChrome()
        } catch {
            FileHandle.standardError.write(
                Data("Nostos native host could not reply to Chrome.\n".utf8)
            )
            exit(1)
        }
    }

    private func jsonData(_ object: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
    }

    private func frameNativeMessage(_ payload: Data) throws -> Data {
        guard payload.count <= maxHostMessageBytes else {
            throw NativeHostError.invalidMessageLength(payload.count)
        }
        var length = UInt32(payload.count).littleEndian
        var message = withUnsafeBytes(of: &length) { Data($0) }
        message.append(payload)
        return message
    }

    private enum WriteOutcome {
        case written(Int)
        case wouldBlock
        case failed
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

    private func readChunk(from descriptor: Int32) throws -> Data? {
        var bytes = [UInt8](repeating: 0, count: 64 * 1024)
        let count = bytes.withUnsafeMutableBytes {
            Darwin.read(descriptor, $0.baseAddress, $0.count)
        }
        if count == 0 {
            return nil
        }
        if count < 0 {
            if errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK {
                return Data()
            }
            throw NativeHostError.systemCall("read", errno)
        }
        return Data(bytes.prefix(Int(count)))
    }

    private func decodeLength(_ bytes: Data) -> Int {
        bytes.enumerated().reduce(0) {
            $0 | (Int($1.element) << ($1.offset * 8))
        }
    }

    private func setNonblocking(_ descriptor: Int32) {
        let flags = fcntl(descriptor, F_GETFL, 0)
        if flags >= 0 {
            _ = fcntl(descriptor, F_SETFL, flags | O_NONBLOCK)
        }
    }
}

do {
    try NativeMessagingBridge().run()
} catch {
    let message = "\(error.localizedDescription)\n"
    FileHandle.standardError.write(Data(message.utf8))
    exit(1)
}
