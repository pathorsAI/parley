import Foundation

public struct CloudError: Error, Equatable {
    public let status: Int
    public let message: String
    /// The response's `Retry-After`, in seconds, when it carried one.
    public var retryAfter: TimeInterval?
    public var isAuthExpired: Bool { status == 401 }
    public static let regionBlockedCode = "region_blocked"
    public var isRegionBlocked: Bool { status == 451 || code == Self.regionBlockedCode }

    /// The machine-readable reason in a `{"error": "<code>"}` body, when the
    /// body is one — `task_daily_limit`, `unknown_task` — and `nil` otherwise.
    public var code: String? {
        guard let data = message.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        return obj["error"] as? String
    }

    public init(status: Int, message: String, retryAfter: TimeInterval? = nil) {
        self.status = status
        self.message = message
        self.retryAfter = retryAfter
    }
}

/// HTTP client for the Parley cloud. Mirrors the desktop's
/// `src/lib/cloud/{client,sync,folders,orgs}.ts` call-for-call; the 401/403
/// discipline is the same — 401 means the session is dead (caller should sign
/// out), 403 is resource-level and must NOT clear auth.
public actor CloudClient: BatchTranscriptionService, DictionarySyncTransport {
    public static let defaultBaseURL = URL(string: "https://api.parley.tw")!

    /// Uploading an hour of compressed audio over a phone network is minutes of
    /// work, and `URLSession`'s 60 s default would kill it well before the
    /// server had a chance to answer. Only the batch-create request gets this;
    /// every other call keeps the default, where a minute of silence really
    /// does mean something is wrong.
    static let batchUploadTimeout: TimeInterval = 300

    private let baseURL: URL
    private let tokenProvider: @Sendable () -> String?
    private let session: URLSession

    public init(
        baseURL: URL = CloudClient.defaultBaseURL,
        session: URLSession = .shared,
        tokenProvider: @escaping @Sendable () -> String?
    ) {
        self.baseURL = baseURL
        self.session = session
        self.tokenProvider = tokenProvider
    }

    /// The hosted sign-in page (`/sign-in`): email+password, Google, and Apple
    /// all live on our origin; on success the browser redirects to `callback`
    /// (`parley://…`) with `?token=`. The app never touches credentials.
    public nonisolated func signInURL(callback: String) -> URL {
        var comps = URLComponents(
            url: baseURL.appendingPathComponent("sign-in"),
            resolvingAgainstBaseURL: false)!
        comps.queryItems = [URLQueryItem(name: "to", value: callback)]
        return comps.url!
    }

    /// Extract `?token=` from the OAuth callback URL (or throw on `?error=`).
    public static func token(fromCallback url: URL) throws -> String {
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        if let err = comps?.queryItems?.first(where: { $0.name == "error" })?.value {
            throw CloudError(status: 0, message: err)
        }
        guard let token = comps?.queryItems?.first(where: { $0.name == "token" })?.value,
            !token.isEmpty
        else { throw CloudError(status: 0, message: "no_token_in_callback") }
        return token
    }

    // MARK: first-party auth (Better Auth emailAndPassword + bearer plugin)

    /// `POST /auth/sign-in/email`. The bearer plugin returns the session token
    /// in the `set-auth-token` response header — that's the credential every
    /// later call sends as `Authorization: Bearer`.
    public func signIn(email: String, password: String) async throws -> String {
        try await authToken(
            path: "auth/sign-in/email", payload: ["email": email, "password": password])
    }

    /// `POST /auth/sign-up/email` — creates the account and signs in.
    public func signUp(name: String, email: String, password: String) async throws -> String {
        try await authToken(
            path: "auth/sign-up/email",
            payload: ["name": name, "email": email, "password": password])
    }

    /// `POST /auth/sign-in/social` with a native Apple identity token — the
    /// server verifies it against Apple's public keys (audience = the app's
    /// bundle id) and returns a session like any other sign-in.
    public func signInApple(idToken: String) async throws -> String {
        try await authToken(
            path: "auth/sign-in/social",
            payload: ["provider": "apple", "idToken": ["token": idToken]])
    }

    private func authToken(path: String, payload: [String: Any]) async throws -> String {
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (_, response) = try await requestWithResponse(
            path, method: "POST", body: body, contentType: "application/json")
        guard let token = response.value(forHTTPHeaderField: "set-auth-token"), !token.isEmpty
        else { throw CloudError(status: response.statusCode, message: "no_session_token") }
        return token
    }

    // MARK: identity / usage

    public func me() async throws -> CloudUser? {
        struct Me: Codable { let user: CloudUser? }
        return try await get("me", as: Me.self).user
    }

    public func usage() async throws -> HostedQuota {
        try await get("me/usage", as: HostedQuota.self)
    }

    public func signOut() async throws {
        _ = try await request("auth/sign-out", method: "POST")
    }

    /// Permanently removes the first-party account and its personal recordings.
    /// The server returns 409 when the account still owns a shared organization;
    /// that workspace must be transferred or removed explicitly first.
    public func deleteAccount() async throws {
        _ = try await request("me", method: "DELETE")
    }

    // MARK: recordings (personal)

    public func listRecordings() async throws -> [CloudRecordingSummary] {
        struct R: Codable { let recordings: [CloudRecordingSummary] }
        return try await get("recordings", as: R.self).recordings
    }

    public func recordingMeta(id: String) async throws -> RecordingMeta {
        let data = try await request("recordings/\(id)/meta")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CloudError(status: 0, message: "bad_meta_json")
        }
        return RecordingMeta(raw: obj)
    }

    /// Idempotent upsert, same two-step order as the desktop: the caller must
    /// upload audio BEFORE pushing a summary claiming `hasAudio`.
    public func pushRecording(id: String, summary: CloudRecordingSummary, meta: RecordingMeta)
        async throws
    {
        let summaryObj = try JSONSerialization.jsonObject(
            with: JSONEncoder().encode(summary)) as? [String: Any] ?? [:]
        let body = try JSONSerialization.data(
            withJSONObject: ["summary": summaryObj, "meta": meta.raw])
        _ = try await request("recordings/\(id)", method: "POST", body: body, contentType: "application/json")
    }

    /// The timeout grows with the body (`AudioUploadTimeout`): an hour of
    /// audio on a weak uplink is minutes of transfer, and the 60 s default cut
    /// those uploads off before the server could answer.
    public func uploadAudio(id: String, ogg: Data) async throws {
        _ = try await request(
            "recordings/\(id)/audio", method: "PUT", body: ogg, contentType: "audio/ogg",
            timeout: AudioUploadTimeout.forBody(bytes: ogg.count))
    }

    /// The same PUT as `uploadAudio`, built without a body, for a transfer the
    /// caller hands to a background `URLSession` with `uploadTask(with:fromFile:)`
    /// — a background session only uploads from a file on disk. Auth and the
    /// client identity header are exactly the ones `uploadAudio` sends.
    ///
    /// The bearer token is captured now, when the request is built; a transfer
    /// the system holds for a long time carries it unchanged. See
    /// `BackgroundUploadPlan.resourceTimeout` for how that is bounded.
    ///
    /// The app signature is made now too, and the transfer carries that
    /// timestamp for as long as the system holds it — which is why the cloud
    /// accepts a timestamp up to 7 days old on this route and the multipart
    /// part route, and nowhere else. `BackgroundAudioUpload` re-signs the
    /// request right before it creates the task, so the clock starts when the
    /// transfer does.
    public nonisolated func audioUploadRequest(id: String, bytes: Int) -> URLRequest {
        makeRequest(
            "recordings/\(id)/audio", method: "PUT", contentType: "audio/ogg",
            timeout: AudioUploadTimeout.forBody(bytes: bytes))
    }

    // MARK: multipart audio (parley#755) — see `MultipartUploadPlan`

    /// Open a multipart upload of recording `id`'s audio.
    public func startMultipartUpload(id: String) async throws -> MultipartUploadPlan.Started {
        let data = try await request("recordings/\(id)/audio/multipart", method: "POST")
        do {
            return try JSONDecoder().decode(MultipartUploadPlan.Started.self, from: data)
        } catch {
            throw CloudError(status: 0, message: "bad_multipart_start")
        }
    }

    /// One part's PUT, built without a body for a background
    /// `uploadTask(with:fromFile:)`, like `audioUploadRequest`.
    public nonisolated func multipartPartRequest(
        id: String, uploadId: String, partNumber: Int, bytes: Int
    ) -> URLRequest {
        var req = makeRequest(
            "recordings/\(id)/audio/multipart/\(uploadId)/\(partNumber)", method: "PUT",
            contentType: "application/octet-stream",
            timeout: AudioUploadTimeout.forBody(bytes: bytes))
        req.setValue(String(bytes), forHTTPHeaderField: "Content-Length")
        return req
    }

    /// Stitch the landed parts into the recording's audio. Returns the size
    /// the server reports for the finished object.
    @discardableResult
    public func completeMultipartUpload(
        id: String, uploadId: String, parts: [MultipartUploadPlan.CompletedPart]
    ) async throws -> Int? {
        struct Body: Encodable { let parts: [MultipartUploadPlan.CompletedPart] }
        struct Answer: Decodable { let ok: Bool?; let size: Int? }
        let data = try await request(
            "recordings/\(id)/audio/multipart/\(uploadId)/complete", method: "POST",
            body: JSONEncoder().encode(Body(parts: parts)), contentType: "application/json",
            timeout: Self.batchUploadTimeout)
        return (try? JSONDecoder().decode(Answer.self, from: data))?.size
    }

    /// Abort a multipart upload. Best effort: an upload the server no longer
    /// has is already as aborted as it gets.
    public func abortMultipartUpload(id: String, uploadId: String) async {
        _ = try? await request("recordings/\(id)/audio/multipart/\(uploadId)", method: "DELETE")
    }

    /// The Ogg back again — the same path `uploadAudio` writes to, which is also
    /// the path the desktop reads (`src/lib/cloud/sync.ts`).
    ///
    /// Streamed rather than fetched in one piece, so `onProgress` can be real.
    /// The alternative was a fraction the UI invents while a single `await`
    /// sits there, and a progress bar that is making its numbers up is worse
    /// than a spinner. Fractions are only reported when the server sent a
    /// length; without one the caller hears nothing until the data arrives.
    ///
    /// An hour of Opus is a few tens of megabytes, which is the same order as
    /// the upload this mirrors — so it keeps the upload's timeout rather than
    /// the default minute.
    public func downloadAudio(
        id: String, onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> Data {
        var skewRetried = false
        var (stream, response): (URLSession.AsyncBytes, URLResponse)
        while true {
            let request = makeRequest(
                "recordings/\(id)/audio", method: "GET", timeout: Self.batchUploadTimeout)
            (stream, response) = try await session.bytes(for: request)
            let http = (response as? HTTPURLResponse) ?? HTTPURLResponse()
            if (200..<300).contains(http.statusCode) { break }
            // The body is the error message, and it is small. Draining it is
            // also what releases the connection.
            var body = Data()
            for try await byte in stream { body.append(byte) }
            // A GET has no body to re-send, so a clock-skew refusal is retried
            // once with a fresh signature, like every buffered call.
            if !skewRetried, AppSignature.adoptSkew(status: http.statusCode, body: body) {
                skewRetried = true
                continue
            }
            UpdateRequired.noteResponse(
                url: http.url ?? request.url, status: http.statusCode, body: body)
            throw CloudError(
                status: http.statusCode, message: String(data: body, encoding: .utf8) ?? "")
        }

        let expected = response.expectedContentLength
        var data = Data()
        if expected > 0 { data.reserveCapacity(Int(expected)) }
        // 32 KB at a time: a per-byte progress call would spend more time
        // publishing than downloading.
        let step = 32 * 1_024
        var sinceReport = 0
        for try await byte in stream {
            data.append(byte)
            sinceReport += 1
            if sinceReport >= step {
                sinceReport = 0
                if expected > 0 {
                    onProgress?(min(1, Double(data.count) / Double(expected)))
                }
            }
        }
        onProgress?(1)
        return data
    }

    public func deleteRecording(id: String) async throws {
        _ = try await request("recordings/\(id)", method: "DELETE")
    }

    /// Server-side copy into an org (`POST /recordings/:id/share`). "Move" =
    /// share + delete personal, in that order (desktop `moveRecordingToOrg`:
    /// a mid-way failure must leave the original intact).
    public func shareRecording(id: String, orgId: String, folderId: String?) async throws {
        var payload: [String: Any] = ["orgId": orgId]
        if let folderId { payload["folderId"] = folderId }
        let body = try JSONSerialization.data(withJSONObject: payload)
        _ = try await request("recordings/\(id)/share", method: "POST", body: body, contentType: "application/json")
    }

    // MARK: folders (personal)

    public func listFolders() async throws -> [CloudFolder] {
        struct F: Codable { let folders: [CloudFolder] }
        return try await get("folders", as: F.self).folders
    }

    /// Create a personal folder (`POST /folders`).
    ///
    /// The id is minted here rather than by the server, matching the desktop's
    /// `createCloudFolder` (`src/lib/cloud/folders.ts`): personal folders are a
    /// local registry mirrored to the cloud, so the id a device already wrote
    /// into a recording's meta has to be the id the row gets. That also makes
    /// the call idempotent — a retry after a timeout re-syncs the same folder
    /// instead of leaving a duplicate behind.
    ///
    /// The desktop ignores the response body; the phone needs the folder back to
    /// file the recording it was just created for. So a `{ folder }` envelope is
    /// used when the server sends one, and otherwise what we asked for is
    /// returned — the request succeeded, and that row is what now exists.
    public func createFolder(name: String) async throws -> CloudFolder {
        // Lowercased to match every other id this app mints for the cloud (see
        // MeetingUploader's recording ids) — one convention, so an id is never
        // the same folder written two ways.
        let id = UUID().uuidString.lowercased()
        let createdAt = Date().timeIntervalSince1970 * 1000
        let body = try JSONSerialization.data(
            withJSONObject: ["id": id, "name": name, "createdAt": createdAt])
        let data = try await request(
            "folders", method: "POST", body: body, contentType: "application/json")
        struct F: Decodable { let folder: CloudFolder }
        if let decoded = try? JSONDecoder().decode(F.self, from: data) { return decoded.folder }
        return CloudFolder(
            id: id, name: name, orgId: nil, createdAt: createdAt, updatedAt: createdAt)
    }

    /// Rename a personal folder (`PATCH /folders/:id`). The server trims the
    /// name and answers `{ ok: true }`, so there is nothing to read back.
    public func renameFolder(id: String, name: String) async throws {
        try await updateFolder(id: id, name: name)
    }

    /// What a folder update does to the folder's note: leave it, set it, or
    /// clear it. Three states because the wire has three — the key omitted,
    /// a string, or JSON null.
    public enum FolderNoteUpdate: Equatable, Sendable {
        case unchanged
        case set(String)
        case clear
    }

    /// Update a personal folder (`PATCH /folders/:id`): its name, its note, or
    /// both in one request. A nil name and an `.unchanged` note leave that field
    /// alone. The server trims both and caps the note at
    /// `FilingPrompt.maxFolderNoteCharacters` code points.
    public func updateFolder(
        id: String, name: String? = nil, note: FolderNoteUpdate = .unchanged
    ) async throws {
        let body = try Self.folderUpdateBody(name: name, note: note)
        _ = try await request(
            "folders/\(id)", method: "PATCH", body: body, contentType: "application/json")
    }

    /// The PATCH body for `updateFolder`, separated out so the tri-state note
    /// can be pinned by a test without a server.
    static func folderUpdateBody(name: String?, note: FolderNoteUpdate) throws -> Data {
        var payload: [String: Any] = [:]
        if let name { payload["name"] = name }
        switch note {
        case .unchanged: break
        case .set(let value): payload["note"] = value
        case .clear: payload["note"] = NSNull()
        }
        return try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    }

    /// Delete a personal folder (`DELETE /folders/:id`). The server re-homes the
    /// recordings in it to the personal root and tombstones the folder in one
    /// batch — no recording is deleted, so the caller only has to move its own
    /// rows to Unfiled.
    public func deleteFolder(id: String) async throws {
        _ = try await request("folders/\(id)", method: "DELETE")
    }

    // MARK: orgs

    public func myOrgs() async throws -> [CloudOrg] {
        try await get("orgs/mine", as: [CloudOrg].self)
    }

    /// Create an organization; the caller becomes its owner
    /// (`POST /auth/organization/create`, better-auth's organization plugin).
    public func createOrg(name: String) async throws -> CloudOrg {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = try JSONSerialization.data(withJSONObject: [
            "name": trimmed, "slug": OrgSlug.make(name: trimmed),
        ])
        let data = try await request(
            "auth/organization/create", method: "POST", body: body,
            contentType: "application/json")
        return try JSONDecoder().decode(CloudOrg.self, from: data)
    }

    /// The server's refusal to list invitations for a session whose email is unverified.
    static let emailUnverifiedForInvitations = "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION"

    /// The signed-in user's invitations that can still be accepted. The server
    /// answers either a bare array or `{ invitations }`; both are read.
    ///
    /// The server only shows invitations to an account that has proved it owns
    /// its email. An email-and-password account has not (the backend sends no
    /// verification mail), so it is refused with a 403. That is "no
    /// invitations you can see", not a failure to load, so it reads as none.
    public func myInvitations(now: Date = Date()) async throws -> [CloudInvitation] {
        let data: Data
        do {
            data = try await request("auth/organization/list-user-invitations")
        } catch let error as CloudError
            where error.status == 403 && error.message.contains(Self.emailUnverifiedForInvitations)
        {
            return []
        }
        let all: [CloudInvitation]
        if let list = try? JSONDecoder().decode([CloudInvitation].self, from: data) {
            all = list
        } else {
            struct Wrapped: Decodable { let invitations: [CloudInvitation]? }
            all = try JSONDecoder().decode(Wrapped.self, from: data).invitations ?? []
        }
        return all.filter { $0.isLive(now: now) }
    }

    /// Accept an invitation: the user becomes a member of that organization.
    public func acceptInvitation(id: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["invitationId": id])
        _ = try await request(
            "auth/organization/accept-invitation", method: "POST", body: body,
            contentType: "application/json")
    }

    public func orgRecordings(orgId: String) async throws -> [CloudRecordingSummary] {
        struct R: Codable { let recordings: [CloudRecordingSummary] }
        return try await get("orgs/\(orgId)/recordings", as: R.self).recordings
    }

    public func orgRecordingMeta(orgId: String, id: String) async throws -> RecordingMeta {
        let data = try await request("orgs/\(orgId)/recordings/\(id)/meta")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CloudError(status: 0, message: "bad_meta_json")
        }
        return RecordingMeta(raw: obj)
    }

    public func orgFolders(orgId: String) async throws -> [CloudFolder] {
        struct F: Codable { let folders: [CloudFolder] }
        return try await get("orgs/\(orgId)/folders", as: F.self).folders
    }

    /// Create a shared folder in an org (`POST /orgs/:orgId/folders`). Unlike a
    /// personal folder the id is the server's: org folders are
    /// server-authoritative with no offline copy to agree with, so only the name
    /// is sent and the `{ folder }` the server answers is the folder.
    public func createOrgFolder(orgId: String, name: String) async throws -> CloudFolder {
        let body = try JSONSerialization.data(withJSONObject: ["name": name])
        let data = try await request(
            "orgs/\(orgId)/folders", method: "POST", body: body, contentType: "application/json")
        struct F: Decodable { let folder: CloudFolder }
        return try JSONDecoder().decode(F.self, from: data).folder
    }

    /// Rename an org folder (`PATCH /orgs/:orgId/folders/:id`). Only the folder's
    /// creator or an org admin/owner may; anyone else gets a `CloudError` with
    /// status 403, which the caller tells apart from a failed request.
    public func renameOrgFolder(orgId: String, id: String, name: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["name": name])
        _ = try await request(
            "orgs/\(orgId)/folders/\(id)", method: "PATCH",
            body: body, contentType: "application/json")
    }

    /// Delete an org folder (`DELETE /orgs/:orgId/folders/:id`): its recordings
    /// move to the org root, none is deleted. Same 403 rule as the rename.
    public func deleteOrgFolder(orgId: String, id: String) async throws {
        _ = try await request("orgs/\(orgId)/folders/\(id)", method: "DELETE")
    }

    public func deleteOrgRecording(orgId: String, id: String) async throws {
        _ = try await request("orgs/\(orgId)/recordings/\(id)", method: "DELETE")
    }

    public func moveOrgRecordingToFolder(orgId: String, id: String, folderId: String?) async throws {
        let body = try JSONSerialization.data(
            withJSONObject: ["folderId": folderId as Any? ?? NSNull()])
        _ = try await request(
            "orgs/\(orgId)/recordings/\(id)/folder", method: "PATCH",
            body: body, contentType: "application/json")
    }

    // MARK: personal dictionary

    /// `GET /v1/dictionary?since=` — entries written since the cursor,
    /// tombstones included. See `DictionarySync`.
    public func pullDictionary(since: Int64?) async throws -> DictionaryPullResponse {
        let query = since.map { [URLQueryItem(name: "since", value: String($0))] } ?? []
        let data = try await request("v1/dictionary", query: query)
        return try JSONDecoder().decode(DictionaryPullResponse.self, from: data)
    }

    /// `PUT /v1/dictionary` — one batch (the server takes up to 500). Answers
    /// with the merged state of every phrase it touched.
    public func pushDictionary(_ entries: [CloudDictionaryEntry]) async throws
        -> DictionaryPushResponse
    {
        let body = try JSONEncoder().encode(["entries": entries])
        let data = try await request(
            "v1/dictionary", method: "PUT", body: body, contentType: "application/json")
        return try JSONDecoder().decode(DictionaryPushResponse.self, from: data)
    }

    // MARK: meeting drafts (read-only)

    /// `GET /v1/drafts` — the account's meeting drafts, as the desktop's draft
    /// sync (`src/lib/cloud/draftSync.ts`) pulls them with no cursor. Drafts
    /// are the user's own, not an organization's. Tombstones may be in the
    /// list; `MeetingDraftSchedule.live` leaves them out. The phone never
    /// writes a draft back (#772).
    public func listDrafts() async throws -> [CloudMeetingDraft] {
        try await get("v1/drafts", as: DraftListResponse.self).drafts
    }

    // MARK: chat

    /// `POST v1/ai/<task>/chat/completions` — one hosted AI task, with `input`
    /// as its user message — handing back the raw chat-completion body, which
    /// the caller reads (`CloudChat.content`). The server builds the prompt
    /// from the task; see `AiTask`. Tagged with the feature the task bills to
    /// (`X-Parley-Feature`), and, like every call, with `X-Parley-Client`. Same
    /// auth header and same 2xx-or-`CloudError` discipline as every call above.
    ///
    /// Every chat call in the process goes through one `ConcurrencyGate` (two
    /// at a time) and `ChatRetryPolicy` (429 honours `Retry-After`, 502 gets a
    /// couple of short retries), so a run of passes after a long meeting
    /// queues instead of hitting the provider's rate limit all at once.
    ///
    /// The task API's own refusals — 404 `unknown_task`, 410
    /// `task_version_retired`, 400 `invalid_task_params`, 413
    /// `payload_too_large`, 429 `task_daily_limit` — arrive as an ordinary
    /// `CloudError` (`code` names which), and every caller already reads a
    /// throw as "keep what the user has".
    func chatCompletion(_ task: AiTask, input: String) async throws -> Data {
        let body = try JSONEncoder().encode(CloudChat.Request(task: task, input: input))
        return try await CloudChat.gate.withSlot {
            try await CloudChat.retryPolicy.run {
                try await self.request(
                    task.path, method: "POST", body: body, contentType: "application/json",
                    headers: [CloudChat.featureHeader: task.feature.rawValue])
            }
        }
    }

    // MARK: live suggestions

    /// How long one live-suggestion request may take before its answer is not
    /// worth showing (the desktop's `REQUEST_TIMEOUT_MS`).
    static let liveSuggestTimeout: TimeInterval = 6

    /// `POST v1/live/suggest` — one live-suggestion request (即時建議), the
    /// body built by `LiveSuggest.buildRequest`, the raw answer handed back for
    /// `LiveSuggest.parseSuggestions`. Tagged `X-Parley-Feature:
    /// live_suggestions` like the desktop's `liveSuggestRun.ts`. Not routed
    /// through the chat gate or retry policy: a suggestion that has to wait or
    /// retry is already stale, and `LiveSuggestEngine` backs off on failure.
    /// Non-2xx throws `CloudError` with the status, as every call does.
    public func liveSuggest(_ body: Data) async throws -> Data {
        try await request(
            "v1/live/suggest", method: "POST", body: body, contentType: "application/json",
            timeout: Self.liveSuggestTimeout,
            headers: [CloudChat.featureHeader: "live_suggestions"])
    }

    /// The remote feature-flag document (`HostReturnPolicy` is its only reader
    /// today). Returns `nil` for "the server has no opinion", which is a normal
    /// state and not an error: until the endpoint is published every device
    /// runs on `FeatureFlags()`, the compiled defaults.
    ///
    /// 404 is folded into that `nil` on purpose. Anything else — a 500, a
    /// timeout, a 401 — throws, because the caller's answer to those is to keep
    /// using the cache rather than to overwrite it with a shrug.
    public func featureFlags() async throws -> FeatureFlags? {
        do {
            return try await get("v1/flags", as: FeatureFlags.self)
        } catch let error as CloudError where error.status == 404 {
            return nil
        }
    }

    // MARK: feedback

    /// `POST /feedback` (spec §3): one report, as `multipart/form-data`.
    ///
    /// The session token goes along when there is one, like on every other
    /// call, and that is the only thing that ties a report to an account. The
    /// server takes a report without it too — a signed-out user whose sign-in
    /// is the thing that is broken is exactly who needs to be able to send one
    /// — so a missing token is not a reason to hold a report back.
    ///
    /// Callers go through `FeedbackQueue.drain`, never straight here: see the
    /// queue for why a report is always queued before it is sent.
    public func submitFeedback(payload: Data, screenshot: Data?) async throws {
        let form = MultipartFormData.feedback(payload: payload, screenshot: screenshot)
        _ = try await request(
            "feedback", method: "POST", body: form.body(), contentType: form.contentType)
    }

    // MARK: hosted batch transcription

    /// Create a job from raw (already compressed) audio; the response is the id.
    /// The options ride in the query under Parley's own names (`diarization`,
    /// `languages`, `terms`). `languages` is omitted entirely when empty so the
    /// cloud auto-detects, rather than being handed an empty list to interpret.
    ///
    /// The audio's length, when known, travels as `X-Parley-Audio-Duration-Ms`
    /// (whole ms); past the cloud's limit the answer is 413 `audio_too_long`
    /// (`CloudError.isAudioTooLong`).
    public func startBatchJob(
        audio: Data, diarization: Bool, languages: [String], terms: [String],
        audioDurationMs: Int64? = nil
    ) async throws -> String {
        var query = [URLQueryItem(name: "diarization", value: diarization ? "1" : "0")]
        if !languages.isEmpty {
            query.append(
                URLQueryItem(name: "languages", value: languages.joined(separator: ",")))
        }
        query += Self.batchTermsQuery(terms)
        var headers: [String: String] = [:]
        if let audioDurationMs { headers[Self.audioDurationHeader] = String(audioDurationMs) }
        let data = try await request(
            "stt/batch", method: "POST", body: audio, contentType: "application/octet-stream",
            query: query, timeout: Self.batchUploadTimeout, headers: headers)
        struct Created: Decodable { let id: String }
        return try JSONDecoder().decode(Created.self, from: data).id
    }

    /// A batch upload's audio length in whole milliseconds; see `startBatchJob`.
    static let audioDurationHeader = "X-Parley-Audio-Duration-Ms"

    /// One repeated `terms` item per term, cleaned and capped like the
    /// streaming hints. The server also splits on commas, so a term that
    /// contains one cannot be sent intact and is left out.
    static func batchTermsQuery(_ terms: [String]) -> [URLQueryItem] {
        ParleyStreamProtocol.cleanVocabulary(terms.filter { !$0.contains(",") })
            .map { URLQueryItem(name: "terms", value: $0) }
    }

    public func batchJobStatus(id: String) async throws -> BatchJobStatus {
        try await get("stt/batch/\(id)", as: BatchJobStatus.self)
    }

    /// The transcript in Parley's own token shape (`?format=parley`): the
    /// streaming token minus `final`, with no marker tokens.
    public func batchTranscript(id: String) async throws -> BatchTranscriptResponse {
        let data = try await request(
            "stt/batch/\(id)/transcript",
            query: [URLQueryItem(name: "format", value: BatchTranscriptResponse.format)])
        return try JSONDecoder().decode(BatchTranscriptResponse.self, from: data)
    }

    /// Best-effort cleanup so the cloud isn't left holding the audio. The
    /// transcript is already downloaded by the time this runs, so every failure
    /// here — expired session, no network, job already gone — is swallowed.
    public func deleteBatchJob(id: String) async {
        _ = try? await request("stt/batch/\(id)", method: "DELETE")
    }

    // MARK: plumbing

    private func get<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
        let data = try await request(path)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func request(
        _ path: String, method: String = "GET", body: Data? = nil, contentType: String? = nil,
        query: [URLQueryItem] = [], timeout: TimeInterval? = nil, headers: [String: String] = [:]
    ) async throws -> Data {
        try await requestWithResponse(
            path, method: method, body: body, contentType: contentType, query: query,
            timeout: timeout, headers: headers
        ).0
    }

    /// One place every call's URL and headers are assembled, so a streamed
    /// response (`downloadAudio`) carries exactly the auth and the timeout a
    /// buffered one does.
    ///
    /// `query` is applied with `URLComponents` rather than being appended to
    /// `path`: `appendingPathComponent` percent-encodes `?` and `&`, so a query
    /// string smuggled through the path arrives as one long, meaningless path
    /// segment.
    private nonisolated func makeRequest(
        _ path: String, method: String = "GET", body: Data? = nil, contentType: String? = nil,
        query: [URLQueryItem] = [], timeout: TimeInterval? = nil, headers: [String: String] = [:]
    ) -> URLRequest {
        var url = baseURL.appendingPathComponent(path)
        if !query.isEmpty,
            var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        {
            comps.queryItems = query
            if let built = comps.url { url = built }
        }
        // Through `ParleyClientIdentity` so the build header and the app
        // signature are on every call, buffered or streamed, without any of
        // them having to remember it. The signature is applied there, last,
        // after the method and `Authorization` are set.
        return ParleyClientIdentity.request(url: url, method: method, bearerToken: tokenProvider()) {
            req in
            if let timeout { req.timeoutInterval = timeout }
            req.httpBody = body
            if let contentType { req.setValue(contentType, forHTTPHeaderField: "Content-Type") }
            for (name, value) in headers { req.setValue(value, forHTTPHeaderField: name) }
        }
    }

    private func requestWithResponse(
        _ path: String, method: String = "GET", body: Data? = nil, contentType: String? = nil,
        query: [URLQueryItem] = [], timeout: TimeInterval? = nil, headers: [String: String] = [:]
    ) async throws -> (Data, HTTPURLResponse) {
        var (data, http) = try await send(
            makeRequest(
                path, method: method, body: body, contentType: contentType, query: query,
                timeout: timeout, headers: headers))
        // Clock skew (app signature v1): the server said our timestamp is out
        // of its window and told us its time. The offset is stored by
        // `adoptSkew`, so this request is rebuilt — fresh timestamp, fresh
        // signature — and sent exactly once more. Every request here carries
        // its body as `Data`, so it can be sent again as is. A second skew
        // answer is an ordinary error: no loop.
        if AppSignature.adoptSkew(status: http.statusCode, body: data) {
            (data, http) = try await send(
                makeRequest(
                    path, method: method, body: body, contentType: contentType, query: query,
                    timeout: timeout, headers: headers))
        }
        // 426 `app_update_required` and 403 `app_signature_invalid` fall
        // through to the plain `CloudError` below. Neither is 401, so neither
        // signs the user out (`CloudError.isAuthExpired`). A 426 also raises
        // `UpdateRequired` (in `send`), which only the app's prompt listens to.
        guard (200..<300).contains(http.statusCode) else {
            let message = String(data: data, encoding: .utf8) ?? ""
            throw CloudError(
                status: http.statusCode, message: message,
                retryAfter: ChatRetryPolicy.retryAfter(http.value(forHTTPHeaderField: "Retry-After")))
        }
        return (data, http)
    }

    private func send(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, resp) = try await session.data(for: req)
        let http = (resp as? HTTPURLResponse) ?? HTTPURLResponse()
        UpdateRequired.noteResponse(url: http.url ?? req.url, status: http.statusCode, body: data)
        return (data, http)
    }
}
