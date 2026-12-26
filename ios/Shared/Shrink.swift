import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Gets a picture ready to go. Do one at a time: iOS stops the Share menu's part of an app at about 120 MB,
/// so nothing here opens a large picture at its full size.
struct Shrink {
    /// Up to here it goes as it is, as most screenshots do.
    private static let small = 4 << 20
    /// What Board takes.
    private static let most = 10 << 20
    private static let taken: [UTType] = [.png, .jpeg, .gif, .webP]

    struct Failure: Error {}

    private let file: URL
    private let source: CGImageSource
    private let type: UTType
    let width: Double
    let height: Double

    init(_ file: URL) throws {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
            let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }),
            let size = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
            let width = size[kCGImagePropertyPixelWidth] as? Double, let height = size[kCGImagePropertyPixelHeight] as? Double
        else { throw Failure() }
        (self.file, self.source, self.type, self.width, self.height) = (file, source, type, width, height)
    }

    /// Puts it in `folder`, and says what Board will call it.
    func write(to folder: URL) throws -> Parcel.Picture {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let size = try Self.bytes(file)
        let factor = Self.factor(width, height)
        // A long page keeps its width, so it stays large
        let isLong = width * height / (factor * factor) > Self.pixels
        let asItIs = Self.taken.contains(type) && size <= (isLong ? Self.most : Self.small)
        let made = folder.appending(path: "\(UUID().uuidString).\(asItIs ? type.preferredFilenameExtension ?? "" : "jpg")")
        if asItIs {
            try FileManager.default.copyItem(at: file, to: made)
        } else {
            guard let image = image(factor: factor) else { throw Failure() }
            try Self.write(image, to: made, quality: 0.82)
            if try Self.bytes(made) > Self.most { try Self.write(image, to: made, quality: 0.5) }
        }
        let digest = SHA256.hash(data: try Data(contentsOf: made, options: .mappedIfSafe))
        // As `imageId` in src/server/image-files.ts makes it
        let id = "img_" + digest.map { String(format: "%02x", $0) }.joined().prefix(20)
        return Parcel.Picture(file: made.lastPathComponent, id: id)
    }

    /// A small one to look at.
    func preview() -> CGImage? {
        image(factor: [8, 4, 2].first { min(width, height) / $0 >= 200 } ?? 1)
    }

    /// Enough to read a whole iPad's screen, or a large screen at half its size.
    private static let pixels = 6_000_000.0

    /// How many times smaller it gets each way, so that words in it can still be read.
    static func factor(_ width: Double, _ height: Double) -> Double {
        let allowed = [1.0, 2, 4, 8].filter { $0 == 1 || min(width, height) / $0 >= 600 }
        return allowed.first { width * height / ($0 * $0) <= pixels } ?? allowed.last!
    }

    /// Opened by the time this returns, as the file may be gone right after.
    private func image(factor: Double) -> CGImage? {
        // These can leave out what they don't need while they open. The others only do when asked by a whole number.
        guard type.conforms(to: .jpeg) || type.conforms(to: .heic) || type.conforms(to: .heif) else {
            return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceSubsampleFactor: Int(factor), kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            // The right way up
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: (max(width, height) / factor).rounded(.down),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static func write(_ image: CGImage, to file: URL, quality: Double) throws {
        guard let made = CGImageDestinationCreateWithURL(file as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { throw Failure() }
        CGImageDestinationAddImage(made, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(made) else { throw Failure() }
    }

    private static func bytes(_ file: URL) throws -> Int {
        try URL(filePath: file.path(percentEncoded: false)).resourceValues(forKeys: [.fileSizeKey]).fileSize ?? .max
    }
}
