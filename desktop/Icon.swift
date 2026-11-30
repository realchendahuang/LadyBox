import Cocoa
import CoreGraphics

guard CommandLine.arguments.count >= 3 else {
    fputs("Usage: swift desktop/Icon.swift <source.png> <output.iconset>\n", stderr)
    exit(2)
}

let source = URL(fileURLWithPath: CommandLine.arguments[1])
let folder = CommandLine.arguments[2]
guard let sourceImage = NSImage(contentsOf: source),
      let sourceCGImage = sourceImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fatalError("Cannot load icon source: \(source.path)")
}

try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)

/// Constructs an Apple HIG continuous-curvature squircle path inside `rect`
/// (standard macOS icon contour, equivalent corner radius ~22.37%).
func makeContinuousSquirclePath(in rect: CGRect) -> CGPath {
    let minSide = min(rect.width, rect.height)
    let r = minSide * 0.2237
    let p = min(r * 1.52866483, minSide * 0.5)
    let a = r * 1.08849323
    let b = r * 0.86840689
    let c = r * 0.66993427
    let d = r * 0.47146165
    let e = r * 0.13099200
    let f = r * 0.06549600

    let minX = rect.minX
    let maxX = rect.maxX
    let minY = rect.minY
    let maxY = rect.maxY

    let path = CGMutablePath()
    // Start on top edge near top-right corner, tracing clockwise (CG y-up coordinates).
    path.move(to: CGPoint(x: maxX - p, y: maxY))

    // Top-right corner
    path.addCurve(to: CGPoint(x: maxX - c, y: maxY - f),
                  control1: CGPoint(x: maxX - a, y: maxY),
                  control2: CGPoint(x: maxX - b, y: maxY))
    path.addCurve(to: CGPoint(x: maxX - f, y: maxY - c),
                  control1: CGPoint(x: maxX - d, y: maxY - e),
                  control2: CGPoint(x: maxX - e, y: maxY - d))
    path.addCurve(to: CGPoint(x: maxX, y: maxY - p),
                  control1: CGPoint(x: maxX, y: maxY - b),
                  control2: CGPoint(x: maxX, y: maxY - a))

    // Right edge to bottom-right corner
    path.addLine(to: CGPoint(x: maxX, y: minY + p))
    path.addCurve(to: CGPoint(x: maxX - f, y: minY + c),
                  control1: CGPoint(x: maxX, y: minY + a),
                  control2: CGPoint(x: maxX, y: minY + b))
    path.addCurve(to: CGPoint(x: maxX - c, y: minY + f),
                  control1: CGPoint(x: maxX - e, y: minY + d),
                  control2: CGPoint(x: maxX - d, y: minY + e))
    path.addCurve(to: CGPoint(x: maxX - p, y: minY),
                  control1: CGPoint(x: maxX - b, y: minY),
                  control2: CGPoint(x: maxX - a, y: minY))

    // Bottom edge to bottom-left corner
    path.addLine(to: CGPoint(x: minX + p, y: minY))
    path.addCurve(to: CGPoint(x: minX + c, y: minY + f),
                  control1: CGPoint(x: minX + a, y: minY),
                  control2: CGPoint(x: minX + b, y: minY))
    path.addCurve(to: CGPoint(x: minX + f, y: minY + c),
                  control1: CGPoint(x: minX + d, y: minY + e),
                  control2: CGPoint(x: minX + e, y: minY + d))
    path.addCurve(to: CGPoint(x: minX, y: minY + p),
                  control1: CGPoint(x: minX, y: minY + b),
                  control2: CGPoint(x: minX, y: minY + a))

    // Left edge to top-left corner
    path.addLine(to: CGPoint(x: minX, y: maxY - p))
    path.addCurve(to: CGPoint(x: minX + f, y: maxY - c),
                  control1: CGPoint(x: minX, y: maxY - a),
                  control2: CGPoint(x: minX, y: maxY - b))
    path.addCurve(to: CGPoint(x: minX + c, y: maxY - f),
                  control1: CGPoint(x: minX + e, y: maxY - d),
                  control2: CGPoint(x: minX + d, y: maxY - e))
    path.addCurve(to: CGPoint(x: minX + p, y: maxY),
                  control1: CGPoint(x: minX + b, y: maxY),
                  control2: CGPoint(x: minX + a, y: maxY))

    path.closeSubpath()
    return path
}

let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
// Apple HIG macOS icon grid: 824x824 artboard with 100px padding on a 1024x1024 canvas.
let iconRect = CGRect(x: 100, y: 100, width: 824, height: 824)
let squirclePath = makeContinuousSquirclePath(in: iconRect)

let iconSpecs: [(String, Int)] = [
    ("icon_16x16", 16),
    ("icon_16x16@2x", 32),
    ("icon_32x32", 32),
    ("icon_32x32@2x", 64),
    ("icon_128x128", 128),
    ("icon_128x128@2x", 256),
    ("icon_256x256", 256),
    ("icon_256x256@2x", 512),
    ("icon_512x512", 512),
    ("icon_512x512@2x", 1024),
]

for (name, size) in iconSpecs {
    guard let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: srgb,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        fatalError("Cannot create sRGB bitmap context for \(name)")
    }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    let scale = CGFloat(size) / 1024.0
    ctx.scaleBy(x: scale, y: scale)

    // Soft Apple HIG bottom drop shadow + contact shadow (rendered in device pixel offsets).
    ctx.saveGState()
    let ambientShadow = CGColor(colorSpace: srgb, components: [0, 0, 0, 0.28])!
    ctx.setShadow(offset: CGSize(width: 0, height: -12.0 * scale), blur: 28.0 * scale, color: ambientShadow)
    ctx.setFillColor(CGColor(colorSpace: srgb, components: [0, 0, 0, 1])!)
    ctx.addPath(squirclePath)
    ctx.fillPath()
    ctx.restoreGState()

    ctx.saveGState()
    let contactShadow = CGColor(colorSpace: srgb, components: [0, 0, 0, 0.16])!
    ctx.setShadow(offset: CGSize(width: 0, height: -3.0 * scale), blur: 8.0 * scale, color: contactShadow)
    ctx.setFillColor(CGColor(colorSpace: srgb, components: [0, 0, 0, 1])!)
    ctx.addPath(squirclePath)
    ctx.fillPath()
    ctx.restoreGState()

    // Clip to continuous-curvature squircle and draw source artwork full-bleed.
    ctx.saveGState()
    ctx.addPath(squirclePath)
    ctx.clip()
    ctx.draw(sourceCGImage, in: iconRect)

    // Subtle inner hairline rim for crisp definition on both light and dark Docks.
    if size >= 64 {
        ctx.addPath(squirclePath)
        ctx.setLineWidth(2.0)
        ctx.setStrokeColor(CGColor(colorSpace: srgb, components: [1, 1, 1, 0.16])!)
        ctx.strokePath()
    }
    ctx.restoreGState()

    guard let rendered = ctx.makeImage() else {
        fatalError("Failed to render \(name)")
    }
    let rep = NSBitmapImageRep(cgImage: rendered)
    rep.size = NSSize(width: size, height: size)
    guard let png = rep.representation(using: .png, properties: [:]) else {
        fatalError("Failed to encode PNG for \(name)")
    }
    try png.write(to: URL(fileURLWithPath: folder + "/" + name + ".png"))
}
