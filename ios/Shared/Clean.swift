import Foundation
import zlib

/// Takes everything out of a picture that isn't needed to show it: where it was taken, with what, when, by
/// whom, and any smaller picture inside. Only what is known to matter for its looks is kept, so nothing has
/// to be recognized first. The pixels are never touched. src/server/clean-image.ts does the same byte for
/// byte, so a picture is called the same here and there, and both are held to the files in tests/pictures.
enum Clean {
    /// Too much so to tell what is what. One whose end never arrived shows as far as it goes, and still does.
    struct Damaged: Error {}

    /// Colours that take more than this to explain are left to whoever shows the picture.
    private static let mostProfile = 1 << 20
    /// What is written anew takes at most this much more than it did: a PNG's profile, which was zipped, and the turn.
    private static let room = mostProfile + 1024

    static func picture(_ data: Data) throws(Damaged) -> Data {
        let b = [UInt8](data)
        let clean = try cleaned(b)
        // Whatever somebody made up, little can't become a lot
        guard clean.count <= b.count + room else { throw Damaged() }
        return Data(clean)
    }

    private static func cleaned(_ b: [UInt8]) throws(Damaged) -> [UInt8] {
        if b.first == 0x89 { return try png(b) }
        if b.first == 0xff { return try jpeg(b) }
        if b.text(0, 3) == "GIF" { return try gif(b) }
        if b.text(8, 4) == "WEBP" { return try webP(b) }
        throw Damaged()
    }

    // MARK: PNG

    /// Pixels, frames and see-through parts, then colours, then how large a dot is.
    private static let pngKeeps: Set = [
        "IHDR", "PLTE", "IDAT", "IEND", "acTL", "fcTL", "fdAT", "tRNS", "bKGD",
        "gAMA", "cHRM", "sRGB", "sBIT", "cICP", "mDCV", "mDCv", "cLLI", "cLLi", "pHYs",
    ]

    private static let pngPixels: Set = ["IDAT", "fdAT", "IEND"]
    private static let pngEnd = Data("IEND".utf8 + [0xae, 0x42, 0x60, 0x82])

    private static func png(_ b: [UInt8]) throws(Damaged) -> [UInt8] {
        var out = try b.part(0, 8)
        var hasProfile = false
        var turned: UInt8?
        var turnAt = 0
        var pixelsAt: Int?
        /// What said which way is up. Exif is what counts, and of each only the first.
        var asked: Set<String> = []
        var at = 8
        while at + 8 <= b.count {
            let size = try b.u32(at)
            let kind = b.text(at + 4, 4)
            guard at + size + 12 <= b.count else {
                // The rest never arrived. With an end in there, how long it says it is can't be right
                let rest = Data(b[at...])
                if !pngPixels.contains(kind) || rest.range(of: pngEnd, in: 8..<rest.count) != nil { break }
                if kind == "IDAT", pixelsAt == nil { pixelsAt = out.count }
                out += rest
                break
            }
            let whole = try b.part(at, size + 12)
            if pngKeeps.contains(kind) {
                if kind == "IDAT", pixelsAt == nil { pixelsAt = out.count }
                out += whole
            } else if kind == "iCCP", !hasProfile {
                hasProfile = true
                let data = try whole.part(8, size)
                let zipped = data.firstIndex(of: 0).map { Array(data.dropFirst($0 + 2)) } ?? []
                if let profile = try profile(unzip(zipped)) { out += pngChunk("iCCP", "icc\0\0".utf8 + zip(profile)) }
            } else if kind == "eXIf", asked.insert(kind).inserted {
                (turned, turnAt) = (turn(try whole.part(8, size)), out.count)
            } else if ["tEXt", "zTXt", "iTXt"].contains(kind), !asked.contains("eXIf"), turned == nil {
                let data = try whole.part(8, size)
                guard let words = [xmp, rawExif].first(where: { data.starts($0) }), asked.insert(words).inserted else {
                    at += size + 12
                    continue
                }
                // Not everybody looks for it behind the pixels
                (turned, turnAt) = (turn(kind, words, Array(data.dropFirst(words.utf8.count))), pixelsAt ?? out.count)
            }
            at += size + 12
            if kind == "IEND" { break }
        }
        guard pixelsAt != nil else { throw Damaged() }
        if let turned { out.insert(contentsOf: pngChunk("eXIf", only(turned)), at: turnAt) }
        return out
    }

    // Where programs wrote down which way is up before PNG had a place for it: Adobe's, and ImageMagick's
    private static let xmp = "XML:com.adobe.xmp\0"
    private static let rawExif = "Raw profile type exif\0"

    private static func turn(_ kind: String, _ name: String, _ data: [UInt8]) -> UInt8? {
        if name == xmp {
            // Whether it is zipped and how, a language, and its name in that
            guard kind == "iTXt", data.count > 2, let language = data[2...].firstIndex(of: 0), let its = data[(language + 1)...].firstIndex(of: 0) else { return nil }
            let rest = Array(data[(its + 1)...])
            let words = Data(data[0] == 1 ? unzip(rest) : rest)
            var from = 0
            while let said = words.range(of: Data("tiff:Orientation".utf8), in: from..<words.count) {
                let after = words[said.upperBound...].prefix(3)
                for mark in ["=\"", "='", ">"] where after.starts(with: mark.utf8) {
                    if let turn = after.dropFirst(mark.utf8.count).first, (UInt8(ascii: "2")...UInt8(ascii: "8")).contains(turn) { return turn - UInt8(ascii: "0") }
                }
                from = said.upperBound
            }
            return nil
        }
        if kind == "iTXt" { return nil }
        // What it is and how long, then Exif, two letters for each byte
        var words = (kind == "zTXt" ? unzip(Array(data.dropFirst())) : data)[...]
        func skip(_ belongs: (UInt8) -> Bool) -> Bool {
            let rest = words.drop(while: belongs)
            defer { words = rest }
            return rest.count < words.count
        }
        let isSpace = { (c: UInt8) in (9...13).contains(c) || c == 0x20 || c == 0xa0 }
        _ = skip(isSpace)
        guard words.starts(with: "exif".utf8) else { return nil }
        words = words.dropFirst(4)
        guard skip(isSpace), skip({ (0x30...0x39).contains($0) }) else { return nil }
        var exif: [UInt8] = []
        var high: UInt8?
        for letter in words where !isSpace(letter) {
            guard let half = Character(Unicode.Scalar(letter)).hexDigitValue.map(UInt8.init) else { break }
            if let whole = high.map({ $0 << 4 | half }) { exif.append(whole) }
            high = high == nil ? half : nil
        }
        return turn(exif.starts("Exif\0") ? Array(exif.dropFirst(6)) : exif)
    }

    private static func pngChunk(_ kind: String, _ data: [UInt8]) -> [UInt8] {
        let named = kind.utf8 + data
        return be32(data.count) + named + be32(Int(crc32(0, named, UInt32(named.count))))
    }

    // MARK: JPEG

    private static func jpeg(_ b: [UInt8]) throws(Damaged) -> [UInt8] {
        var jfif: [UInt8]?
        var turned: UInt8?
        var profiles: [UInt8: [UInt8]] = [:]
        var profileAt = 0
        var rest: [[UInt8]] = []
        var shows = false
        var at = 2
        while at + 1 < b.count {
            let marker = b[at + 1]
            // Bytes that belong to nothing, which every program skips
            if b[at] != 0xff || marker == 0xff {
                at += 1
                continue
            }
            if marker < 0xc0 || (0xd0...0xd8).contains(marker) {
                at += 2
                continue
            }
            if marker == 0xd9 {
                // What comes after the end is more pictures, or a film
                rest.append(try b.part(at, 2))
                break
            }
            // The rest never arrived, or nobody can tell what it is
            guard at + 4 <= b.count, case let size = try b.u16(at + 2), size >= 2, at + size + 2 <= b.count else { break }
            let whole = try b.part(at, size + 2)
            let data = Array(whole.dropFirst(4))
            at += size + 2
            switch marker {
            case 0xda:
                shows = true
                let end = endOfScan(b, at)
                rest += [whole, try b.part(at, end - at)]
                at = end
            case 0xc0...0xcf, 0xdb...0xdf:
                rest.append(whole)
            case 0xe0 where data.starts("JFIF\0") && data.count >= 12:
                // Up to the size of its small picture, which is then none
                if jfif == nil { jfif = [0xff, 0xe0, 0, 16] + (try data.part(0, 12)) + [0, 0] }
            case 0xe1 where data.starts("Exif\0"):
                if turned == nil { turned = turn(Array(data.dropFirst(6))) }
            case 0xe2 where data.starts("ICC_PROFILE\0") && data.count >= 14:
                if profiles.isEmpty { profileAt = rest.count }
                profiles[data[12]] = Array(data.dropFirst(14))
            case 0xee where data.starts("Adobe") && data.count >= 12:
                // Says how its colours are written down
                rest.append([0xff, 0xee, 0, 14] + (try data.part(0, 12)))
            default:
                break
            }
        }
        guard shows else { throw Damaged() }
        let pieces = profiles.sorted { $0.key < $1.key }.flatMap(\.value)
        if let colours = try profile(pieces) { rest.insert(contentsOf: profileSegments(colours), at: profileAt) }
        var out = try b.part(0, 2) + (jfif ?? [])
        if let turned { out += segment(0xe1, "Exif\0\0".utf8 + only(turned)) }
        for part in rest { out += part }
        return out
    }

    /// Where the pixels that start at `start` stop: at the next marker that begins something else. There can be any
    /// number of ff before a marker, also before one that is part of the pixels, and one that means nothing ends nothing.
    private static func endOfScan(_ b: [UInt8], _ start: Int) -> Int {
        var at = start
        while let found = b[min(at, b.count)...].firstIndex(of: 0xff), found + 1 < b.count {
            let next = b[found + 1]
            if next >= 0xc0, next != 0xff, !(0xd0...0xd7).contains(next) { return found }
            at = found + (next == 0xff ? 1 : 2)
        }
        return b.count
    }

    private static func segment(_ marker: UInt8, _ data: [UInt8]) -> [UInt8] {
        [0xff, marker] + be32(data.count + 2).suffix(2) + data
    }

    private static func profileSegments(_ profile: [UInt8]) -> [[UInt8]] {
        let most = 65_519
        let count = (profile.count + most - 1) / most
        return (0..<count).map { n in
            segment(0xe2, "ICC_PROFILE\0".utf8 + [UInt8(truncatingIfNeeded: n + 1), UInt8(truncatingIfNeeded: count)] + profile[n * most..<min((n + 1) * most, profile.count)])
        }
    }

    // MARK: GIF

    private static func gif(_ b: [UInt8]) throws(Damaged) -> [UInt8] {
        func colours(_ flags: UInt8) -> Int { flags & 0x80 != 0 ? 3 << (Int(flags & 7) + 1) : 0 }
        var at = 13 + colours(try b.byte(10))
        var out = try b.part(0, at)
        /// How the next frame is shown.
        var control: [UInt8] = []
        var shows = false
        while at < b.count {
            if b[at] == 0x2c {
                // Where it stops, or all there is when the rest never arrived
                let pixels = at + 9 < b.count ? at + 10 + colours(b[at + 9]) + 1 : b.count
                let end = endOfBlocks(b, pixels) ?? b.count
                if pixels < b.count {
                    out += control + b[at..<end]
                    shows = true
                }
                control = []
                at = end
            } else if b[at] == 0x21 {
                guard let end = endOfBlocks(b, at + 2) else { break }
                let label = try b.byte(at + 1)
                let first = try b.part(at + 3, Int(try b.byte(at + 2)))
                let next = at + 3 + first.count
                if label == 0xf9, first.count == 4 { control = try b.part(at, 7) + [0] }
                // Words to show belong to the control before them
                if label == 0x01 { control = [] }
                if label == 0xff, first.starts("NETSCAPE2.0") || first.starts("ANIMEXTS1.0"), b[next] == 3, b[next + 1] == 1 {
                    // How often it plays
                    out += try b.part(at, next + 4 - at) + [0]
                }
                at = end
            } else {
                // The end, or nobody reads on from here
                out.append(0x3b)
                break
            }
        }
        guard shows else { throw Damaged() }
        return out
    }

    /// Nil when the last of them never arrived.
    private static func endOfBlocks(_ b: [UInt8], _ start: Int) -> Int? {
        var at = start
        while at < b.count, b[at] != 0 { at += 1 + Int(b[at]) }
        return at < b.count ? at + 1 : nil
    }

    // MARK: WebP

    private static let webPPixels: Set = ["ALPH", "VP8 ", "VP8L"]

    private static func webP(_ b: [UInt8]) throws(Damaged) -> [UInt8] {
        let says = 8 + (try b.le32(4))
        var head: [UInt8]?
        var has: UInt8 = 0
        var out: [UInt8] = []
        var shows = false
        /// How much of the last one never arrived.
        var missing = 0
        for (kind, data, size) in try webPChunks(b, 12, says) {
            if data.count < size {
                guard webPPixels.contains(kind) else { break }
                // It says how long it would have been, or nobody shows what there is
                out += webPChunk(kind, data, size)
                missing = size + size & 1 - data.count
                shows = true
                break
            }
            switch kind {
            case "VP8X" where head == nil && out.isEmpty:
                head = try data.part(0, 10)
            case "ICCP":
                guard has & 0x20 == 0, let profile = try profile(data) else { continue }
                has |= 0x20
                out += webPChunk(kind, profile)
            case "EXIF":
                guard has & 0x08 == 0, let turn = turn(data.starts("Exif\0") ? Array(data.dropFirst(6)) : data) else { continue }
                has |= 0x08
                out += webPChunk(kind, only(turn))
            case "ANMF":
                var frame = try data.part(0, 16)
                for (kind, data, _) in try webPChunks(data, 16, data.count) where webPPixels.contains(kind) { frame += webPChunk(kind, data) }
                out += webPChunk(kind, frame)
                shows = true
            case "ANIM":
                out += webPChunk(kind, data)
            case "ALPH", "VP8 ", "VP8L":
                out += webPChunk(kind, data)
                shows = true
            default:
                break
            }
        }
        guard shows else { throw Damaged() }
        if let head {
            // Whether it moves or can be seen through stays. What else there is may have gone
            out = webPChunk("VP8X", [head[0] & 0x12 | has, 0, 0, 0] + head.dropFirst(4)) + out
        }
        return "RIFF".utf8 + be32(out.count + 4 + missing).reversed() + "WEBP".utf8 + out
    }

    /// Those up to `end`. The last one has less than its size when the rest of the file never arrived.
    private static func webPChunks(_ b: [UInt8], _ start: Int, _ end: Int) throws(Damaged) -> [(String, [UInt8], Int)] {
        var chunks: [(String, [UInt8], Int)] = []
        var at = start
        while at + 8 <= min(end, b.count) {
            let size = try b.le32(at + 4)
            // Nobody reads on from here
            guard at + 8 + size <= end else { break }
            chunks.append((b.text(at, 4), Array(b[at + 8..<min(at + 8 + size, b.count)]), size))
            at += 8 + size + size & 1
        }
        return chunks
    }

    private static func webPChunk(_ kind: String, _ data: [UInt8], _ size: Int? = nil) -> [UInt8] {
        let size = size ?? data.count
        return kind.utf8 + be32(size).reversed() + data + [UInt8](repeating: 0, count: size == data.count ? size & 1 : 0)
    }

    // MARK: Which way is up

    /// The turn that Exif asks for, from 2 to 8, or nil when the picture is the right way up as it is.
    private static func turn(_ tiff: [UInt8]) -> UInt8? {
        let little = tiff.text(0, 4) == "II*\0"
        guard little || tiff.text(0, 4) == "MM\0*" else { return nil }
        // Too broken for anybody to turn it by, when something is missing
        guard let at = try? little ? tiff.le32(4) : tiff.u32(4), let count = try? tiff.u16(at, little: little) else { return nil }
        for entry in (0..<count).map({ at + 2 + $0 * 12 }) {
            guard let tag = try? tiff.u16(entry, little: little) else { return nil }
            guard tag == 0x0112 else { continue }
            guard let turn = try? tiff.u16(entry + 8, little: little), (2...8).contains(turn) else { return nil }
            return UInt8(turn)
        }
        return nil
    }

    /// Exif that says this and nothing else.
    private static func only(_ turn: UInt8) -> [UInt8] {
        [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0]
    }

    // MARK: Colours

    private static let profileKeeps: Set = [
        "A2B0", "A2B1", "A2B2", "A2B3", "B2A0", "B2A1", "B2A2", "B2A3", "D2B0", "D2B1", "D2B2", "D2B3", "B2D0", "B2D1", "B2D2", "B2D3",
        "rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC", "kTRC", "aarg", "aagg", "aabg", "wtpt", "bkpt", "chad", "gamt", "lumi", "cicp",
    ]

    /// What the numbers in the picture mean as colours, without the rest: a screenshot from a Mac carries the
    /// serial number of its screen in here. Nil for one that can't be read, which no program uses, and for one
    /// that says something twice or would come out larger, which no program makes.
    private static func profile(_ b: [UInt8]) throws(Damaged) -> [UInt8]? {
        guard b.count >= 132, b.text(36, 4) == "acsp" else { return nil }
        var head = try b.part(0, 128)
        // Who made it, when, for which device and with what
        for n in [4..<8, 24..<36, 40..<44, 48..<56, 80..<128].joined() { head[n] = 0 }
        let count = try b.u32(128)
        guard count <= 200, b.count >= 132 + count * 12 else { return nil }
        var tags: [(kind: String, at: Int, size: Int)] = []
        for entry in (0..<count).map({ 132 + $0 * 12 }) {
            let tag = (kind: b.text(entry, 4), at: try b.u32(entry + 4), size: try b.u32(entry + 8))
            guard profileKeeps.contains(tag.kind) else { continue }
            guard tag.at + tag.size <= b.count, !tags.contains(where: { $0.kind == tag.kind }) else { return nil }
            tags.append(tag)
        }
        let start = 132 + tags.count * 12
        var table: [UInt8] = []
        var data: [UInt8] = []
        // Red, green and blue often share one curve. The same bytes in any other way were made to grow
        var placed: [Range<Int>: Int] = [:]
        var left = b.count - start
        for tag in tags {
            let from = tag.at..<tag.at + tag.size
            let at = placed[from] ?? start + data.count
            if placed.updateValue(at, forKey: from) == nil {
                left -= tag.size
                if left < 0 { return nil }
                data += b[from] + [UInt8](repeating: 0, count: -tag.size & 3)
            }
            table += tag.kind.utf8 + be32(at) + be32(tag.size)
        }
        head.replaceSubrange(0..<4, with: be32(start + data.count))
        return head + be32(tags.count) + table + data
    }

    private static func unzip(_ b: [UInt8]) -> [UInt8] {
        var size = uLongf(mostProfile)
        var out = [UInt8](repeating: 0, count: Int(size))
        guard uncompress(&out, &size, b, uLong(b.count)) == Z_OK else { return [] }
        return Array(out.prefix(Int(size)))
    }

    /// Put in a PNG's kind of zip without making it smaller, so that it comes out the same everywhere.
    private static func zip(_ b: [UInt8]) -> [UInt8] {
        let most = 65_535
        var out: [UInt8] = [0x78, 0x01]
        for at in stride(from: 0, to: b.count, by: most) {
            let block = b[at..<min(at + most, b.count)]
            let size = [UInt8](be32(block.count).suffix(2).reversed())
            out += [at + most >= b.count ? 1 : 0] + size + size.map { ~$0 } + block
        }
        return out + be32(Int(adler32(1, b, UInt32(b.count))))
    }

    private static func be32(_ n: Int) -> [UInt8] {
        [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: n >> $0) }
    }
}

// MARK: Bytes

extension [UInt8] {
    /// Exactly these, or it is damaged.
    fileprivate func part(_ at: Int, _ size: Int) throws(Clean.Damaged) -> [UInt8] {
        guard at + size <= count else { throw Clean.Damaged() }
        return Array(self[at..<at + size])
    }

    fileprivate func byte(_ at: Int) throws(Clean.Damaged) -> UInt8 {
        guard at < count else { throw Clean.Damaged() }
        return self[at]
    }

    fileprivate func u16(_ at: Int, little: Bool = false) throws(Clean.Damaged) -> Int {
        let (one, two) = (Int(try byte(at)), Int(try byte(at + 1)))
        return little ? two << 8 | one : one << 8 | two
    }

    fileprivate func u32(_ at: Int) throws(Clean.Damaged) -> Int { try u16(at) << 16 | u16(at + 2) }
    fileprivate func le32(_ at: Int) throws(Clean.Damaged) -> Int { try u16(at, little: true) | u16(at + 2, little: true) << 16 }

    fileprivate func text(_ at: Int, _ size: Int) -> String {
        String(String.UnicodeScalarView(self[Swift.min(at, count)..<Swift.min(at + size, count)].map { Unicode.Scalar($0) }))
    }

    fileprivate func starts(_ text: String) -> Bool { starts(with: text.utf8) }
}
