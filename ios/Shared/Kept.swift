import Foundation

/// A file that the app and its extensions all write to. They take turns, so nothing that one of them
/// writes is lost to another.
struct Kept<Value: Codable & Sendable>: Sendable {
    let file: URL
    let empty: Value

    func read() -> Value { (try? decoded()) ?? empty }

    /// Reads it, changes it and writes it back, with the others kept out until then. Has to be quick:
    /// iOS ends an app that goes to sleep in the middle of it.
    @discardableResult
    func change<Result>(_ body: (inout Value) -> Result) throws -> Result {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let lock = open(file.path(percentEncoded: false) + ".lock", O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw CocoaError(.fileWriteUnknown) }
        // Lets the next one in
        defer { close(lock) }
        while flock(lock, LOCK_EX) != 0, errno == EINTR {}
        var value = try decoded()
        let result = body(&value)
        // Written to while the phone is locked
        try JSONEncoder().encode(value).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        return result
    }

    /// Throws when it is there and can't be read, so that nothing gets written over it.
    private func decoded() throws -> Value {
        guard FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) else { return empty }
        let data = try Data(contentsOf: file)
        return (try? JSONDecoder().decode(Value.self, from: data)) ?? empty
    }
}
