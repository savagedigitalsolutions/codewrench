// Screenshots of only the requested apps' windows. Everything else is left black.

import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

func pngBase64(_ image: CGImage) throws -> String {
  let data = NSMutableData()
  guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)
  else { throw HelperFailure(code: "capture_failed", message: "Could not encode the screenshot.") }
  CGImageDestinationAddImage(destination, image, nil)
  guard CGImageDestinationFinalize(destination) else {
    throw HelperFailure(code: "capture_failed", message: "Could not encode the screenshot.")
  }
  return (data as Data).base64EncodedString()
}

@available(macOS 14.0, *)
func capture(
  appIds: [String], maxWidth: Int, maxHeight: Int, region: Region?, displayId: String?
) async throws -> [String: Any] {
  guard CGPreflightScreenCaptureAccess() else {
    throw HelperFailure(code: "permission_denied", message: "CodeWrench needs Screen Recording permission.")
  }
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  let requested = try displayId.map { name -> Display in
    guard let display = displays().first(where: { $0.name == name }) else { throw unknownDisplay }
    return display
  }
  let displayID = requested?.id ?? CGMainDisplayID()
  let shareable = content.displays.first { $0.displayID == displayID }
  guard let display = shareable ?? (requested == nil ? content.displays.first : nil)
  else { throw HelperFailure(code: "capture_failed", message: "No display to capture.") }
  let wanted = Set(appIds.map { $0.lowercased() })
  let allowedPids = Set(
    NSWorkspace.shared.runningApplications.filter { wanted.contains(appId($0).lowercased()) }.map(\.processIdentifier))
  // Only the allowed apps' own windows: everything else is left black.
  let windows = content.windows.filter { window in
    guard let owner = window.owningApplication else { return false }
    return allowedPids.contains(owner.processID) || wanted.contains(owner.bundleIdentifier.lowercased())
  }
  let filter = SCContentFilter(display: display, including: windows)
  let screen = requested?.bounds ?? mainDisplayBounds()
  // The region comes in input coordinates; the display's own begin at its corner.
  let source = region.map {
    CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height)
      .offsetBy(dx: -screen.origin.x, dy: -screen.origin.y)
  } ?? CGRect(origin: .zero, size: screen.size)
  let scale = requested?.scale ?? 1
  let (width, height) = fittedSize(
    width: Int(source.width * scale), height: Int(source.height * scale), maxWidth: maxWidth, maxHeight: maxHeight)
  let configuration = SCStreamConfiguration()
  configuration.sourceRect = source
  configuration.width = width
  configuration.height = height
  configuration.showsCursor = true
  // The configuration does not retain its colour; keep it alive until the capture is done.
  let black = CGColor(red: 0, green: 0, blue: 0, alpha: 1)
  configuration.backgroundColor = black
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
  withExtendedLifetime(black) {}
  var result: [String: Any] = [
    "mimeType": "image/png",
    "dataBase64": try pngBase64(image),
    "width": image.width,
    "height": image.height,
    "screenWidth": Int(screen.width),
    "screenHeight": Int(screen.height),
  ]
  if let requested, !requested.isMain {
    result["screenX"] = Int(screen.origin.x)
    result["screenY"] = Int(screen.origin.y)
  }
  return result
}

private let unknownDisplay = HelperFailure(code: "not_found", message: "That display is not connected.")
