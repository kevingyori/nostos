import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private static let trustedPollInterval: TimeInterval = 30
    private static let untrustedPollInterval: TimeInterval = 1

    private let bridge = TabBridge()
    private let panel = SwitcherPanel()
    private var controller: SwitcherController!
    private var keyboardMonitor: KeyboardMonitor!
    private let browserExtensionInstaller = BrowserExtensionInstaller()
    private var statusItem: NSStatusItem!
    private var statusMenuItem: NSMenuItem!
    private var trustMenuItem: NSMenuItem!
    private var maximumTabsMenu: NSMenu!
    private var trustTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        configureMenuBar()
        do {
            try ApplicationLaunchControl.clearUserQuit()
            try browserExtensionInstaller.refreshNativeHostManifest()
        } catch {
            presentError(
                title: "Nostos setup could not be refreshed",
                error: error
            )
        }

        controller = SwitcherController(
            panel: panel,
            maximumTabs: SwitcherPreferences.maximumTabs,
            activate: { [weak bridge] tabId, windowId in
                bridge?.activate(tabId: tabId, windowId: windowId)
            }
        )
        keyboardMonitor = KeyboardMonitor(controller: controller)
        keyboardMonitor.onTrustChanged = { [weak self] trusted in
            self?.updateTrustStatus(trusted)
        }
        bridge.onSnapshot = { [weak self] snapshot in
            self?.controller.update(snapshot: snapshot)
            self?.statusMenuItem.title = "Chrome connected"
        }
        bridge.onPreview = { [weak self] preview in
            self?.controller.update(preview: preview)
        }
        bridge.onFavicon = { [weak self] favicon in
            self?.controller.update(favicon: favicon)
        }
        bridge.onConnectionChanged = { [weak self] connected in
            self?.statusMenuItem.title = connected
                ? "Chrome connected"
                : "Waiting for Chrome"
        }

        do {
            try bridge.start()
        } catch {
            presentFatalError(error)
            return
        }

        if !keyboardMonitor.start() {
            keyboardMonitor.requestTrust()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        trustTimer?.invalidate()
        keyboardMonitor?.stop()
        bridge.stop()
    }

    @objc private func requestAccessibility() {
        keyboardMonitor.requestTrust()
        if let url = URL(
            string:
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        ) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func quit() {
        do {
            try ApplicationLaunchControl.recordUserQuit()
        } catch {
            presentError(
                title: "Nostos could not disable automatic launch",
                error: error
            )
            return
        }
        NSApp.terminate(nil)
    }

    @objc private func selectMaximumTabs(_ sender: NSMenuItem) {
        let maximumTabs = sender.tag
        SwitcherPreferences.maximumTabs = maximumTabs
        controller.setMaximumTabs(maximumTabs)
        updateMaximumTabsMenu()
    }

    @objc private func installChromeExtension() {
        do {
            let installation = try browserExtensionInstaller.install()
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(
                installation.directory.path,
                forType: .string
            )
            NSWorkspace.shared.activateFileViewerSelecting([
                installation.directory
            ])
            try browserExtensionInstaller.openChromeExtensions {
                [weak self] error in
                guard let error else {
                    return
                }
                DispatchQueue.main.async {
                    self?.presentError(
                        title: "Chrome could not be opened",
                        error: error
                    )
                }
            }

            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = "Nostos is ready to add to Chrome"
            alert.informativeText = """
                The extension and native messaging host are installed locally.

                In Chrome, enable Developer mode, click Load unpacked, and \
                choose the Chrome Extension folder revealed in Finder. Its \
                path is also on your clipboard.
                """
            alert.addButton(withTitle: "OK")
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
        } catch {
            presentError(
                title: "Chrome extension installation failed",
                error: error
            )
        }
    }

    @objc private func installCommandLineTool() {
        do {
            let destination = try CommandLineToolInstaller.install()
            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = "Command line tool installed"
            alert.informativeText = """
                Run "nostos list" and "nostos switch <tab>" from Terminal or \
                an agent. The tool is linked at \(destination.path).
                """
            alert.addButton(withTitle: "OK")
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
        } catch {
            presentError(
                title: "Command line tool installation failed",
                error: error
            )
        }
    }

    private func configureMenuBar() {
        statusItem = NSStatusBar.system.statusItem(
            withLength: NSStatusItem.squareLength
        )
        statusItem.button?.image = NSImage(
            systemSymbolName: "rectangle.3.group",
            accessibilityDescription: "Nostos tab switcher"
        )

        let menu = NSMenu()
        statusMenuItem = NSMenuItem(
            title: "Waiting for Chrome",
            action: nil,
            keyEquivalent: ""
        )
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())

        let installExtensionItem = NSMenuItem(
            title: "Install Chrome Extension...",
            action: #selector(installChromeExtension),
            keyEquivalent: ""
        )
        installExtensionItem.target = self
        menu.addItem(installExtensionItem)

        let installToolItem = NSMenuItem(
            title: "Install Command Line Tool...",
            action: #selector(installCommandLineTool),
            keyEquivalent: ""
        )
        installToolItem.target = self
        menu.addItem(installToolItem)

        trustMenuItem = NSMenuItem(
            title: "Grant Accessibility Access...",
            action: #selector(requestAccessibility),
            keyEquivalent: ""
        )
        trustMenuItem.target = self
        menu.addItem(trustMenuItem)

        maximumTabsMenu = NSMenu()
        for maximumTabs in SwitcherPreferences.maximumTabOptions {
            let item = NSMenuItem(
                title: "\(maximumTabs)",
                action: #selector(selectMaximumTabs(_:)),
                keyEquivalent: ""
            )
            item.target = self
            item.tag = maximumTabs
            maximumTabsMenu.addItem(item)
        }
        let maximumTabsItem = NSMenuItem(
            title: "Maximum Tabs",
            action: nil,
            keyEquivalent: ""
        )
        maximumTabsItem.submenu = maximumTabsMenu
        menu.addItem(maximumTabsItem)
        updateMaximumTabsMenu()
        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "Quit Nostos",
            action: #selector(quit),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)
        statusItem.menu = menu
    }

    private func updateMaximumTabsMenu() {
        let selectedValue = SwitcherPreferences.maximumTabs
        for item in maximumTabsMenu.items {
            item.state = item.tag == selectedValue ? .on : .off
        }
    }

    private func updateTrustStatus(_ trusted: Bool) {
        let title = trusted
            ? "Accessibility Access Granted"
            : "Grant Accessibility Access..."
        if trustMenuItem.title != title {
            trustMenuItem.title = title
        }
        if trustMenuItem.isEnabled == trusted {
            trustMenuItem.isEnabled = !trusted
        }

        trustTimer?.invalidate()
        let timer = Timer(
            timeInterval: trusted
                ? Self.trustedPollInterval
                : Self.untrustedPollInterval,
            repeats: false
        ) { [weak self] _ in
            guard let self else {
                return
            }
            _ = self.keyboardMonitor.start()
        }
        trustTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func presentFatalError(_ error: Error) {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "Nostos could not start"
        alert.informativeText = error.localizedDescription
        alert.addButton(withTitle: "Quit")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
        NSApp.terminate(nil)
    }

    private func presentError(title: String, error: Error) {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = title
        alert.informativeText = error.localizedDescription
        alert.addButton(withTitle: "OK")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }
}

let application = NSApplication.shared
let delegate = AppDelegate()
application.delegate = delegate
application.run()
