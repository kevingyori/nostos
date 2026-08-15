import Darwin
import Foundation

private let maxChromeMessageBytes = 64 * 1024 * 1024
private let maxHostMessageBytes = 1024 * 1024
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
            return "Native message length \(length) is outside the allowed range."
        case .pathTooLong:
            return "The Nostos socket path is too long."
        case let .systemCall(name, code):
            return "\(name) failed: \(String(cString: strerror(code)))"
        }
    }
}

private final class NativeMessagingBridge {
    private var chromeBuffer = Data()
    private var appBuffer = Data()
    private var socketDescriptor: Int32 = -1

    deinit {
        if socketDescriptor >= 0 {
            Darwin.close(socketDescriptor)
        }
    }

    func run() throws {
        socketDescriptor = try connectToApp()
        try writeNativeMessage(
            Data(#"{"type":"host-ready"}"#.utf8)
        )

        while true {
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
            let result = descriptors.withUnsafeMutableBufferPointer {
                Darwin.poll($0.baseAddress, nfds_t($0.count), -1)
            }
            if result < 0 {
                if errno == EINTR {
                    continue
                }
                throw NativeHostError.systemCall("poll", errno)
            }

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

            let terminalEvents = Int16(POLLERR | POLLHUP | POLLNVAL)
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
            let length = chromeBuffer.prefix(4).enumerated().reduce(0) {
                $0 | (Int($1.element) << ($1.offset * 8))
            }
            guard length <= maxChromeMessageBytes else {
                throw NativeHostError.invalidMessageLength(length)
            }
            guard chromeBuffer.count >= length + 4 else {
                break
            }

            var payload = chromeBuffer.subdata(in: 4..<(length + 4))
            payload.append(0x0a)
            try writeAll(payload, to: socketDescriptor)
            chromeBuffer.removeSubrange(0..<(length + 4))
        }
        return true
    }

    private func readAppMessages() throws -> Bool {
        guard let chunk = try readChunk(from: socketDescriptor) else {
            return false
        }
        appBuffer.append(chunk)

        while let newlineIndex = appBuffer.firstIndex(of: 0x0a) {
            let payload = appBuffer.subdata(in: 0..<newlineIndex)
            appBuffer.removeSubrange(0...newlineIndex)
            if !payload.isEmpty {
                try writeNativeMessage(payload)
            }
        }
        return true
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
            if errno == EINTR {
                return Data()
            }
            throw NativeHostError.systemCall("read", errno)
        }
        return Data(bytes.prefix(Int(count)))
    }

    private func writeNativeMessage(_ payload: Data) throws {
        guard payload.count <= maxHostMessageBytes else {
            throw NativeHostError.invalidMessageLength(payload.count)
        }
        var length = UInt32(payload.count).littleEndian
        var message = withUnsafeBytes(of: &length) { Data($0) }
        message.append(payload)
        try writeAll(message, to: STDOUT_FILENO)
    }

    private func writeAll(_ data: Data, to descriptor: Int32) throws {
        try data.withUnsafeBytes { bytes in
            guard let baseAddress = bytes.baseAddress else {
                return
            }
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(
                    descriptor,
                    baseAddress.advanced(by: offset),
                    bytes.count - offset
                )
                if count < 0 {
                    if errno == EINTR {
                        continue
                    }
                    throw NativeHostError.systemCall("write", errno)
                }
                offset += count
            }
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
