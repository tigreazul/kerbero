// Genera build/icon.icns a partir de build/icon.svg. Uso (desde la raíz): swift scripts/icon.swift
import AppKit

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let svg = root.appendingPathComponent("build/icon.svg")
let out = root.appendingPathComponent("build/icon.icns")
let set = FileManager.default.temporaryDirectory.appendingPathComponent("kerbero-\(UUID().uuidString).iconset")
guard let img = NSImage(contentsOf: svg) else { fatalError("No se pudo leer \(svg.path)") }
try FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)

for pt in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let px = pt * scale
    let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    img.draw(in: NSRect(x: 0, y: 0, width: px, height: px))
    NSGraphicsContext.restoreGraphicsState()
    let name = "icon_\(pt)x\(pt)\(scale == 2 ? "@2x" : "").png"
    try rep.representation(using: .png, properties: [:])!.write(to: set.appendingPathComponent(name))
  }
}

let p = Process()
p.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
p.arguments = ["-c", "icns", set.path, "-o", out.path]
try p.run()
p.waitUntilExit()
try? FileManager.default.removeItem(at: set)
guard p.terminationStatus == 0 else { fatalError("iconutil falló") }
print("Generado \(out.path)")
