enum KeyboardEventKind {
    case keyDown
    case keyUp
    case flagsChanged
}

enum KeyboardIntent: Equatable {
    case begin
    case move(Int)
    case finish
    case suppress
    case passThrough
}

enum SwitcherKeyCode {
    static let tab: Int64 = 48
    static let leftArrow: Int64 = 123
    static let rightArrow: Int64 = 124
}

func keyboardIntent(
    kind: KeyboardEventKind,
    keyCode: Int64,
    controlPressed: Bool,
    shiftPressed: Bool,
    isSwitching: Bool,
    isChromeFrontmost: Bool
) -> KeyboardIntent {
    if kind == .flagsChanged, isSwitching, !controlPressed {
        return .finish
    }

    if kind == .keyDown {
        if !isSwitching,
           keyCode == SwitcherKeyCode.tab,
           controlPressed,
           isChromeFrontmost {
            return .begin
        }
        guard isSwitching, controlPressed else {
            return .passThrough
        }

        if keyCode == SwitcherKeyCode.tab {
            return .move(shiftPressed ? -1 : 1)
        }
        if keyCode == SwitcherKeyCode.leftArrow {
            return .move(-1)
        }
        if keyCode == SwitcherKeyCode.rightArrow {
            return .move(1)
        }
    }

    if kind == .keyUp,
       isSwitching,
       (
           keyCode == SwitcherKeyCode.tab
               || keyCode == SwitcherKeyCode.leftArrow
               || keyCode == SwitcherKeyCode.rightArrow
       ) {
        return .suppress
    }

    return .passThrough
}
