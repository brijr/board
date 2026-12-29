import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Gets a picture ready to go. Do one at a time: iOS stops the Share menu's part of an app at about 120 MB,
/// so nothing here opens a large picture at its full size.
struct Shrink {
    /// Up to here its pixels go as they are, as those of most screenshots do.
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
    /// Which way is up, as Exif says it.
    private let turn: Int

    init(_ file: URL) throws {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
            let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }),
            let size = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
            let width = size[kCGImagePropertyPixelWidth] as? Double, let height = size[kCGImagePropertyPixelHeight] as? Double
        else { throw Failure() }
        (self.file, self.source, self.type, self.width, self.height) = (file, source, type, width, height)
        turn = size[kCGImagePropertyOrientation] as? Int ?? 1
    }

    /// Puts it in `folder` with nothing in it but the picture, and says what Board will call it.
    func write(to folder: URL) throws -> Parcel.Picture {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let (data, type) = try ready()
        let made = folder.appending(path: "\(UUID().uuidString).\(type.preferredFilenameExtension ?? "")")
        try data.write(to: made)
        return Parcel.Picture(file: made.lastPathComponent, id: Self.id(data))
    }

    /// As `imageId` in src/server/image-files.ts makes it.
    static func id(_ data: Data) -> String {
        "img_" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined().prefix(20)
    }

    private func ready() throws -> (Data, UTType) {
        let factor = Self.factor(width, height)
        // A long page keeps its width, so it stays large
        let isLong = width * height / (factor * factor) > Self.pixels
        if Self.taken.contains(type), try Self.bytes(file) <= (isLong ? Self.most : Self.small),
            let clean = try? Clean.picture(Data(contentsOf: file)) {
            return (clean, type)
        }
        // What this makes has only what can be seen, also of a picture too damaged to clean
        guard let image = image(factor: factor) else { throw Failure() }
        let made = try jpeg(image, quality: 0.82)
        return (made.count > Self.most ? try jpeg(image, quality: 0.5) : made, .jpeg)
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

    /// These can leave out what they don't need while they open, and turn. The others only do the first, when
    /// asked by a whole number.
    private var opensUpright: Bool {
        type.conforms(to: .jpeg) || type.conforms(to: .heic) || type.conforms(to: .heif)
    }

    /// Opened by the time this returns, as the file may be gone right after.
    private func image(factor: Double) -> CGImage? {
        guard opensUpright else {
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

    private func jpeg(_ image: CGImage, quality: Double) throws -> Data {
        let data = NSMutableData()
        guard let made = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { throw Failure() }
        var options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        if !opensUpright { options[kCGImagePropertyOrientation] = turn }
        CGImageDestinationAddImage(made, image, options as CFDictionary)
        guard CGImageDestinationFinalize(made) else { throw Failure() }
        // iOS adds the size, and the whole description of the colours
        return try Clean.picture(data as Data)
    }

    private static func bytes(_ file: URL) throws -> Int {
        try URL(filePath: file.path(percentEncoded: false)).resourceValues(forKeys: [.fileSizeKey]).fileSize ?? .max
    }
}
