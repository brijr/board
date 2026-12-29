import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

/// Held to the same files as src/server/clean-image.ts: tests/images.test.ts says what is in them.
struct CleanTests {
    private static let pictures = Bundle(for: Here.self).resourceURL!.appending(path: "pictures")
    private final class Here {}

    /// What each is called once it is clean.
    private static let names: [String: String] = {
        let data = try? Data(contentsOf: pictures.appending(path: "clean.json"))
        return data.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
    }()

    private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    private func file(_ name: String) -> URL { Self.pictures.appending(path: name) }

    private func source(_ data: Data) throws -> CGImageSource {
        try #require(CGImageSourceCreateWithData(data as CFData, nil))
    }

    /// Every pixel of every frame, with its colours worked out.
    private func pixels(_ source: CGImageSource) throws -> [Data] {
        try (0..<CGImageSourceGetCount(source)).map { n in
            let image = try #require(CGImageSourceCreateImageAtIndex(source, n, nil))
            let context = try #require(CGContext(
                data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                space: CGColorSpace(name: CGColorSpace.displayP3)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            return Data(bytes: try #require(context.data), count: image.width * image.height * 4)
        }
    }

    /// Everything iOS can read about a picture, apart from how it looks: GPS, Exif, IPTC and XMP.
    private func told(_ source: CGImageSource) -> [String] {
        let all = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any] ?? [:]
        let groups = [kCGImagePropertyGPSDictionary, kCGImagePropertyExifDictionary, kCGImagePropertyExifAuxDictionary, kCGImagePropertyIPTCDictionary]
            .map { $0 as String }.filter { all[$0] != nil }
        let tags = CGImageSourceCopyMetadataAtIndex(source, 0, nil).flatMap { CGImageMetadataCopyTags($0) as? [CGImageMetadataTag] } ?? []
        return groups + tags.compactMap { CGImageMetadataTagCopyName($0) as String? }
    }

    private func turn(_ source: CGImageSource) -> Int {
        (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])?[kCGImagePropertyOrientation] as? Int ?? 1
    }

    @Test func `the pictures are there`() { #expect(Self.names.count == 22) }

    /// iOS opens no WebP whose end never arrived, so these don't go from a phone. A browser does.
    private static let unopened: Set = ["cut.webp", "cut-moving.webp"]

    @Test(arguments: unopened)
    func `comes out as Board makes it, also when iOS can't open it`(_ name: String) throws {
        let clean = try Clean.picture(Data(contentsOf: file(name)))
        #expect(Shrink.id(clean) == Self.names[name])
        #expect(try Clean.picture(clean) == clean)
        #expect(throws: Shrink.Failure.self) { try Shrink(file(name)) }
    }

    @Test(arguments: names.keys.filter { !unopened.contains($0) }.sorted())
    func `comes out as Board makes it, and looks the same`(_ name: String) throws {
        let before = try Data(contentsOf: file(name))
        let picture = try Shrink(file(name)).write(to: folder)
        let after = try Data(contentsOf: folder.appending(path: picture.file))
        #expect(picture.id == Self.names[name])
        #expect(try Clean.picture(after) == after)

        let (was, now) = (try source(before), try source(after))
        #expect(try pixels(now) == pixels(was))
        #expect(turn(now) == turn(was))
        // Which way is up is all that is left, and only where it matters
        #expect(told(now).filter { $0 != "Orientation" } == [])
        #expect(after.range(of: Data("SECRET".utf8)) == nil)
    }

    /// A photo as an iPhone keeps it: turned, with a place, a camera and an owner in it.
    private func photo(_ width: Int, _ height: Int, _ type: UTType) throws -> URL {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let context = try #require(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.displayP3)!,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        // White at the top left, as the file has it
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill([CGRect(x: 0, y: height / 2, width: width / 2, height: height / 2)])
        let made = folder.appending(path: "in.\(type.preferredFilenameExtension!)")
        let to = try #require(CGImageDestinationCreateWithURL(made as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, try #require(context.makeImage()), [
            kCGImagePropertyOrientation: 6,
            kCGImagePropertyGPSDictionary: [
                kCGImagePropertyGPSLatitude: 12.58, kCGImagePropertyGPSLatitudeRef: "N",
                kCGImagePropertyGPSLongitude: 65.72, kCGImagePropertyGPSLongitudeRef: "W",
            ],
            kCGImagePropertyExifDictionary: [kCGImagePropertyExifBodySerialNumber: "SECRET", kCGImagePropertyExifDateTimeOriginal: "2001:02:03 04:05:06"],
            kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "SECRET", kCGImagePropertyTIFFArtist: "SECRET"],
            kCGImagePropertyIPTCDictionary: [kCGImagePropertyIPTCCity: "SECRET"],
        ] as CFDictionary)
        #expect(CGImageDestinationFinalize(to))
        #expect(told(try source(Data(contentsOf: made))).contains(kCGImagePropertyGPSDictionary as String))
        return made
    }

    @Test(arguments: [(UTType.heic, 1200, 800), (.heic, 4032, 3024), (.jpeg, 4032, 3024), (.jpeg, 1200, 800), (.tiff, 1200, 800), (.tiff, 4032, 3024)])
    func `a photo made anew or smaller says nothing either, and is the right way up`(_ type: UTType, _ width: Int, _ height: Int) throws {
        let picture = try Shrink(photo(width, height, type)).write(to: folder)
        let data = try Data(contentsOf: folder.appending(path: picture.file))
        #expect(told(try source(data)).filter { $0 != "Orientation" } == [])
        #expect(data.range(of: Data("SECRET".utf8)) == nil)
        #expect(try Clean.picture(data) == data)

        // As it is shown, the top left of the file is at the top right
        let small = try #require(CGImageSourceCreateThumbnailAtIndex(source(data), 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 90,
        ] as CFDictionary))
        #expect(small.height > small.width)
        let context = try #require(CGContext(
            data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.draw(small, in: CGRect(x: 0, y: 0, width: 2, height: 2))
        let dots = try #require(context.data).assumingMemoryBound(to: UInt8.self)
        #expect([0, 4, 8, 12].map { dots[$0] > 128 } == [false, true, false, false])
    }

    @Test func `a damaged one is made anew from what can be seen, or doesn't go`() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for name in Self.names.keys.sorted() {
            let whole = try Data(contentsOf: file(name))
            for part in [5, 15, 40, 80, 95] {
                let cut = folder.appending(path: "cut")
                try whole.prefix(whole.count * part / 100).write(to: cut)
                guard let picture = try? Shrink(cut).write(to: folder) else { continue }
                let data = try Data(contentsOf: folder.appending(path: picture.file))
                #expect(data.range(of: Data("SECRET".utf8)) == nil)
                #expect(told(try source(data)).filter { $0 != "Orientation" } == [])
                #expect(try Clean.picture(data) == data)
            }
        }
    }

    @Test func `cut off is damaged`() throws {
        let photo = try Data(contentsOf: file("photo.jpg"))
        #expect(throws: Clean.Damaged.self) { try Clean.picture(photo.prefix(300)) }
        #expect(throws: Clean.Damaged.self) { try Clean.picture(Data()) }
    }

    @Test func `little can't become a lot`() throws {
        #expect(try Clean.picture(Data(contentsOf: file("swollen.png"))) == Data(contentsOf: file("plain.png")))
    }
}
