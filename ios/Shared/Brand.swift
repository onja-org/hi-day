import SwiftUI

/// The hiday brand, as the web app defines it: the tokens are the
/// "Hi Day brand tokens" in frontend/src/app/globals.css, and the rules
/// (which colours pair, how buttons and panels look) are in
/// frontend/CLAUDE.md. Keep the two in step.
///
/// Pairing rule from the brand guide: ink text on every bright; white text
/// only on volt and ink. Never white text on sun, mint or punch.
enum Brand {
    static let sun = Color(hex: 0xFFC72C)
    static let sunTint = Color(hex: 0xFFF0C4)
    static let ink = Color(hex: 0x121117)
    static let inkRaised = Color(hex: 0x1E1C25)
    static let inkMuted = Color(hex: 0x4A4852)
    static let inkSoft = Color(hex: 0xC9C6D1)
    static let chalk = Color(hex: 0xF8F6F1)
    static let volt = Color(hex: 0x3D5AFE)
    static let voltLight = Color(hex: 0x8A9BFF)
    static let voltTint = Color(hex: 0xDDE3FF)
    static let mint = Color(hex: 0x2BD99F)
    static let mintTint = Color(hex: 0xCFF7E8)
    static let punch = Color(hex: 0xFF4F33)
    /// Darker than punch and mint, for small text and destructive buttons
    /// (the web's `error` / `success`).
    static let error = Color(hex: 0xDC2626)
    static let success = Color(hex: 0x16A34A)

    /// `rounded-brand-sm`: buttons, fields, rows.
    static let radiusSmall: CGFloat = 14
    /// `rounded-brand`: cards and sheets.
    static let radius: CGFloat = 20
}

// MARK: - Type

extension Font {
    /// Bricolage Grotesque, the display face: headings and the wordmark.
    static func brandDisplay(_ size: CGFloat, relativeTo style: Font.TextStyle = .title) -> Font {
        .custom(size >= 28 ? "BricolageGrotesque-ExtraBold" : "BricolageGrotesque-Bold", size: size, relativeTo: style)
    }

    /// Figtree, the body face.
    static func brand(_ size: CGFloat, _ weight: BrandWeight = .regular, relativeTo style: Font.TextStyle = .body) -> Font {
        .custom(weight.figtree, size: size, relativeTo: style)
    }

    /// JetBrains Mono, for live timers and headline numbers (`font-data`).
    static func brandData(_ size: CGFloat, bold: Bool = true, relativeTo style: Font.TextStyle = .body) -> Font {
        .custom(bold ? "JetBrainsMono-Bold" : "JetBrainsMono-Medium", size: size, relativeTo: style)
    }
}

enum BrandWeight {
    case regular, medium, semibold, bold, extraBold

    var figtree: String {
        switch self {
        case .regular: return "Figtree-Regular"
        case .medium: return "Figtree-Medium"
        case .semibold: return "Figtree-SemiBold"
        case .bold: return "Figtree-Bold"
        case .extraBold: return "Figtree-ExtraBold"
        }
    }
}

// MARK: - Buttons

/// The desktop app's buttons (desktop/src/renderer/styles.css `.button`):
/// a 3pt ink border on a 14pt radius, an extra-bold label, no shadow.
/// Sun is the main call to action, with ink text; primary is volt with
/// chalk text; secondary is white; destructive is the darker red.
struct BrandButtonStyle: ButtonStyle {
    enum Kind { case sun, primary, secondary, destructive }

    var kind: Kind = .sun
    var height: CGFloat = 50

    func makeBody(configuration: Configuration) -> some View {
        BrandButtonBody(configuration: configuration, kind: kind, height: height)
    }
}

private struct BrandButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let kind: BrandButtonStyle.Kind
    let height: CGFloat
    @Environment(\.isEnabled) private var isEnabled

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: Brand.radiusSmall, style: .continuous)
    }

    private var fill: Color {
        switch kind {
        case .sun: return Brand.sun
        case .primary: return Brand.volt
        case .secondary: return .white
        case .destructive: return Brand.error
        }
    }

    private var text: Color {
        switch kind {
        case .sun, .secondary: return Brand.ink
        case .primary, .destructive: return Brand.chalk
        }
    }

    var body: some View {
        configuration.label
            .font(.brand(16, .extraBold, relativeTo: .headline))
            .foregroundStyle(text)
            .lineLimit(1)
            .padding(.horizontal, 14)
            .frame(maxWidth: .infinity, minHeight: height)
            .background(fill, in: shape)
            // `filter: brightness(0.95)` on the desktop's hover.
            .overlay(shape.fill(Brand.ink.opacity(configuration.isPressed ? 0.08 : 0)))
            .overlay(shape.strokeBorder(Brand.ink, lineWidth: 3))
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(isEnabled ? 1 : 0.45)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == BrandButtonStyle {
    static var brandSun: BrandButtonStyle { BrandButtonStyle(kind: .sun) }
    static var brandPrimary: BrandButtonStyle { BrandButtonStyle(kind: .primary) }
    static var brandSecondary: BrandButtonStyle { BrandButtonStyle(kind: .secondary) }
    static var brandDestructive: BrandButtonStyle { BrandButtonStyle(kind: .destructive) }
}

/// The square Play/Stop toggle on the timer card (`.timer-toggle`): sun
/// with an ink play triangle when idle, volt with an ink stop square while
/// running, inside a 3pt chalk border.
struct TimerToggleStyle: ButtonStyle {
    let isRunning: Bool

    func makeBody(configuration: Configuration) -> some View {
        TimerToggleBody(configuration: configuration, isRunning: isRunning)
    }
}

private struct TimerToggleBody: View {
    let configuration: ButtonStyleConfiguration
    let isRunning: Bool
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        configuration.label
            .labelStyle(.iconOnly)
            .font(.system(size: 24, weight: .black))
            .foregroundStyle(Brand.ink)
            .frame(width: 64, height: 64)
            .background(isRunning ? Brand.volt : Brand.sun, in: shape)
            .overlay(shape.fill(Brand.ink.opacity(configuration.isPressed ? 0.1 : 0)))
            .overlay(shape.strokeBorder(Brand.chalk, lineWidth: 3))
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.95 : 1)
            .opacity(isEnabled ? 1 : 0.4)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - Surfaces

/// Shapes a brand card. The hero card is the desktop's timer card: ink,
/// 20pt radius, with a hard, unblurred sun shadow offset 5pt. An everyday
/// card is white with a 2pt ink border.
struct BrandCard: ViewModifier {
    var hero = false

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Brand.radius, style: .continuous)
        if hero {
            content
                .foregroundStyle(Brand.chalk)
                .background(Brand.ink, in: shape)
                .background(shape.fill(Brand.sun).offset(x: 5, y: 5))
        } else {
            content
                .background(.white, in: shape)
                .overlay(shape.strokeBorder(Brand.ink, lineWidth: 2))
        }
    }
}

extension View {
    func brandCard(hero: Bool = false) -> some View {
        modifier(BrandCard(hero: hero))
    }

    /// A field-like control: white, 2pt ink border, 14pt radius.
    func brandField() -> some View {
        let shape = RoundedRectangle(cornerRadius: Brand.radiusSmall, style: .continuous)
        return self
            .font(.brand(16))
            .padding(.horizontal, 14)
            .frame(minHeight: 48)
            .background(.white, in: shape)
            .overlay(shape.strokeBorder(Brand.ink, lineWidth: 2))
    }
}

/// A short, tinted notice with an icon: sun tint for something to know,
/// punch tint for something wrong.
struct BrandNotice: View {
    enum Tone { case info, warning }

    let text: String
    let systemImage: String
    var tone: Tone = .info

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Brand.radiusSmall, style: .continuous)
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: systemImage)
                .font(.system(size: 15, weight: .semibold))
            Text(text)
                .font(.brand(15, .medium, relativeTo: .callout))
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(Brand.ink)
        .padding(14)
        .background(tone == .info ? Brand.sunTint : Color(hex: 0xFFDCD5), in: shape)
        .overlay(shape.strokeBorder(Brand.ink, lineWidth: 2))
    }
}

/// The small uppercase label above a group, like the web's section labels.
struct BrandSectionLabel: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased())
            .font(.brand(13, .extraBold, relativeTo: .footnote))
            .tracking(1.0)
            .foregroundStyle(Brand.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 4)
    }
}

// MARK: - Logo

/// The mark and "hi day" wordmark, as in the desktop title bar.
struct BrandLockup: View {
    var size: CGFloat = 17

    var body: some View {
        HStack(spacing: 8) {
            BrandMark(size: size * 1.5, onSun: false)
            Text("hi day")
                .font(.custom("BricolageGrotesque-ExtraBold", size: size, relativeTo: .headline))
                .tracking(-0.04 * size)
                .foregroundStyle(Brand.ink)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("hi day")
    }
}

/// The rising sun with clock hands, drawn so the widget extension (which
/// has no copy of the asset catalog) can show it too. `onSun` is the sun
/// square with an ink sun, as on the app icon; otherwise an ink square with
/// a sun sun, as in the title bar.
struct BrandMark: View {
    var size: CGFloat = 52
    var onSun = true

    var body: some View {
        Canvas { context, canvasSize in
            let s = canvasSize.width / 120
            let back = onSun ? Brand.sun : Brand.ink
            let front = onSun ? Brand.ink : Brand.sun
            func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s, y: y * s) }

            context.fill(Path(roundedRect: CGRect(origin: .zero, size: canvasSize), cornerRadius: 28 * s, style: .continuous), with: .color(back))

            var sun = Path()
            sun.move(to: p(24, 84))
            sun.addArc(center: p(60, 84), radius: 36 * s, startAngle: .degrees(180), endAngle: .degrees(0), clockwise: false)
            sun.closeSubpath()
            context.fill(sun, with: .color(front))

            let round = StrokeStyle(lineWidth: 8 * s, lineCap: .round)
            var rays = Path()
            rays.move(to: p(60, 40)); rays.addLine(to: p(60, 30))
            rays.move(to: p(91.1, 52.9)); rays.addLine(to: p(98.2, 45.8))
            rays.move(to: p(28.9, 52.9)); rays.addLine(to: p(21.8, 45.8))
            context.stroke(rays, with: .color(front), style: round)

            var hands = Path()
            hands.move(to: p(60, 84)); hands.addLine(to: p(60, 62))
            hands.move(to: p(60, 84)); hands.addLine(to: p(75, 74))
            context.stroke(hands, with: .color(back), style: StrokeStyle(lineWidth: 6 * s, lineCap: .round))

            var line = Path()
            line.move(to: p(30, 100)); line.addLine(to: p(90, 100))
            context.stroke(line, with: .color(Brand.punch), style: round)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The initial in a white circle with an ink border (`.user-avatar`).
struct BrandAvatar: View {
    let name: String
    var size: CGFloat = 32

    private var initial: String {
        name.trimmingCharacters(in: .whitespaces).first.map { String($0).uppercased() } ?? "?"
    }

    var body: some View {
        Text(initial)
            .font(.brand(size * 0.43, .extraBold))
            .foregroundStyle(Brand.ink)
            .frame(width: size, height: size)
            .background(.white, in: Circle())
            .overlay(Circle().strokeBorder(Brand.ink, lineWidth: 2))
    }
}

/// The sun title bar with the lockup on the left (`.titlebar` on the
/// desktop): a 3pt ink rule underneath, the sun running up under the
/// status bar.
struct BrandTitleBar<Trailing: View>: View {
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            BrandLockup()
            Spacer(minLength: 0)
            trailing()
        }
        .padding(.horizontal, 16)
        .frame(height: 52)
        .background(Brand.sun.ignoresSafeArea(edges: .top))
        .overlay(alignment: .bottom) {
            Rectangle().fill(Brand.ink).frame(height: 3)
        }
    }
}
