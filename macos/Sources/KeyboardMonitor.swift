import AppKit
import ApplicationServices

final class KeyboardMonitor {
    var onTrustChanged: ((Bool) -> Void)?

    private let controller: SwitcherController
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?

    init(controller: SwitcherController) {
        self.controller = controller
    }

    var isTrusted: Bool {
        AXIsProcessTrusted()
    }

    func requestTrust() {
        let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue()
        AXIsProcessTrustedWithOptions(
            [promptKey as String: true] as CFDictionary
        )
    }

    @discardableResult
    func start() -> Bool {
        guard isTrusted else {
            tearDownEventTap()
            onTrustChanged?(false)
            return false
        }
        if let eventTap, CGEvent.tapIsEnabled(tap: eventTap) {
            onTrustChanged?(true)
            return true
        }
        tearDownEventTap()

        let mask =
            (1 << CGEventType.keyDown.rawValue)
            | (1 << CGEventType.keyUp.rawValue)
            | (1 << CGEventType.flagsChanged.rawValue)

        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: CGEventMask(mask),
            callback: { _, type, event, context in
                guard let context else {
                    return Unmanaged.passUnretained(event)
                }
                let monitor = Unmanaged<KeyboardMonitor>
                    .fromOpaque(context)
                    .takeUnretainedValue()
                return monitor.handle(type: type, event: event)
            },
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            onTrustChanged?(false)
            return false
        }

        let source = CFMachPortCreateRunLoopSource(
            kCFAllocatorDefault,
            tap,
            0
        )
        eventTap = tap
        runLoopSource = source
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        onTrustChanged?(true)
        return true
    }

    func stop() {
        tearDownEventTap()
    }

    private func tearDownEventTap() {
        controller.cancelSwitch()
        if let runLoopSource {
            CFRunLoopRemoveSource(
                CFRunLoopGetMain(),
                runLoopSource,
                .commonModes
            )
        }
        if let eventTap {
            CFMachPortInvalidate(eventTap)
        }
        eventTap = nil
        runLoopSource = nil
    }

    private func handle(
        type: CGEventType,
        event: CGEvent
    ) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout
            || type == .tapDisabledByUserInput {
            if let eventTap {
                CGEvent.tapEnable(tap: eventTap, enable: true)
            }
            return Unmanaged.passUnretained(event)
        }

        let flags = event.flags
        let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
        let kind: KeyboardEventKind
        switch type {
        case .keyDown:
            kind = .keyDown
        case .keyUp:
            kind = .keyUp
        case .flagsChanged:
            kind = .flagsChanged
        default:
            return Unmanaged.passUnretained(event)
        }
        let intent = keyboardIntent(
            kind: kind,
            keyCode: keyCode,
            controlPressed: flags.contains(.maskControl),
            shiftPressed: flags.contains(.maskShift),
            isSwitching: controller.state.isSwitching,
            isChromeFrontmost: isChromeFrontmost()
        )

        switch intent {
        case .begin:
            if controller.beginSwitch() {
                return nil
            }
        case let .move(offset):
            controller.move(by: offset)
            return nil
        case .finish:
            controller.finishSwitch()
        case .suppress:
            return nil
        case .passThrough:
            break
        }

        return Unmanaged.passUnretained(event)
    }

    private func isChromeFrontmost() -> Bool {
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            == "com.google.Chrome"
    }
}
