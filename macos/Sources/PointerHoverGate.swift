import Foundation

/// Gates pointer hover for the switcher panel.
///
/// When the panel appears under a stationary cursor, AppKit delivers hover
/// events for the card beneath the pointer even though the mouse never moved.
/// The gate blocks hover until the pointer has actually travelled from where
/// it was when the panel appeared.
struct PointerHoverGate {
    static let movementThreshold = 1.0

    private var origin: CGPoint?

    /// Suppresses hover until the pointer moves away from `location`.
    mutating func arm(at location: CGPoint) {
        origin = location
    }

    /// Reports whether hover may act at `location`. The movement requirement
    /// is consumed the first time the pointer travels far enough.
    mutating func allowsHover(at location: CGPoint) -> Bool {
        guard let origin else {
            return true
        }

        let offsetX = location.x - origin.x
        let offsetY = location.y - origin.y
        guard offsetX * offsetX + offsetY * offsetY
            >= Self.movementThreshold * Self.movementThreshold else {
            return false
        }

        self.origin = nil
        return true
    }
}
