# Parley iOS — release checklist

Parley iOS is the cloud companion for face-to-face meetings. It records the
phone microphone, streams it through the hosted Parley relay, and syncs the
Ogg recording plus transcript to the same account as the desktop app. Since 1.1
it also ships a voice-typing keyboard extension, and since 1.9 it can import an
audio file the user picks — decoding it on device and batch-transcribing it
through the same hosted endpoint the desktop's upload path uses — so an
imported meeting lands in the library like a recorded one. It does not capture
phone calls or other apps' audio.

Already configured for the Pathors Apple team (`SXHVCQXJHZ`):

- Bundle IDs: `com.pathors.parley.ios`, `com.pathors.parley.ios.keyboard`,
  `com.pathors.parley.ios.activities` (the Live Activity widget, since 1.15)
- App Group: `group.com.pathors.parley.ios` (the app ↔ keyboard transcript handoff)
- App Store Connect app: `Parley` (`6795031201`)
- Sign in with Apple capability and hosted Better Auth Apple provider
- Hosted login page: `https://api.parley.tw/sign-in`

## Release build

**Preferred: tag and let CI do it.**

```bash
# bump CFBundleVersion in ios/App/project.yml first — see below
git tag ios-v1.1 && git push origin ios-v1.1
```

[`ios-release.yml`](../.github/workflows/ios-release.yml) archives, exports, and
uploads to TestFlight. It refuses to build if the tag disagrees with
`CFBundleShortVersionString`, and keeps the `.ipa` and dSYMs as run artifacts —
a TestFlight crash report is unreadable without the dSYMs from the exact archive
that produced the build.

It authenticates with the `APPLE_API_KEY_CONTENT` / `APPLE_API_KEY` /
`APPLE_API_ISSUER` secrets, the same App Store Connect API key the desktop
workflow notarizes with. The key creates this run's provisioning profiles and
authenticates the TestFlight upload; it is deliberately **not** passed to
`xcodebuild` — see below.

**Signing on the runner is not Xcode-managed, and this is the part that will
confuse you.** A runner's keychain is empty, so Xcode's cloud signing is
supposed to fetch an identity. It does — but only a *development* one, and then
`-exportArchive` fails with:

```
error: exportArchive Cloud signing permission error
error: exportArchive No profiles for 'com.pathors.parley.ios' were found
```

That message reads like a permissions problem and is not one. This document
used to claim the API key's role was too narrow; it isn't. Probing the API with
the current key returns `200` on `/v1/users`, which a Developer-role key cannot
read at all, and it mints certificates and profiles without complaint. The
actual cause was that **the team held no iOS Distribution certificate** — only
`DEVELOPMENT` certificates and the macOS `DEVELOPER_ID_APPLICATION_G2` the
desktop app notarizes with — so cloud signing had nothing to find.

There is one now, and it is long-lived:

| secret | what it is |
| --- | --- |
| `APPLE_IOS_DIST_P12` | base64 of the `Apple Distribution: … (SXHVCQXJHZ)` identity, expires 2027-08-19 |
| `APPLE_IOS_DIST_P12_PASSWORD` | its passphrase |

[`.github/scripts/asc_signing.py install`](../.github/scripts/asc_signing.py)
imports that into a throwaway keychain, creates an `IOS_APP_STORE` profile per
bundle id against it, installs those profiles into both directories Xcode reads
them from, and writes the two files the build signs with. `cleanup` deletes the
profiles and the keychain and **never touches a certificate**.

Profiles are per-run on purpose: creating them is silent and free, and a fresh
one can never be stale against the certificate or the bundle ids' capabilities.

### The app signing key

| secret / variable | what it is |
| --- | --- |
| `PARLEY_APP_SIGNING_KEY_IOS` (secret) | the iOS key of Parley app request signature v1, the same string the cloud holds in `APP_SIGNATURE_KEYS` |
| `PARLEY_APP_SIGNING_KID_IOS` (variable) | its key id, `[a-z0-9-]{1,16}`, e.g. `ios-1` |

The archive step passes both to `xcodebuild` as environment variables (not
build settings, which xcodebuild prints into each script phase's log), and the
app target's pre-build script (`ios/scripts/gen-app-signing-key.sh`) compiles
the key in masked. An empty secret is a warning, not a failure: the build sends
no signature. After export, a step fails the run if the raw key string appears
anywhere in the archived `.app` or the unzipped IPA. Rotating the key means a
new kid and key here and on the cloud; old builds keep the old kid until the
cloud drops it.

### Both xcodebuild steps sign manually, and neither may mint anything

The archive is given a generated `.xcconfig`; the export is given a generated
`ExportOptions.plist`. Neither gets `-allowProvisioningUpdates` and neither gets
the API key, so **no step can create a certificate or a profile**, and a signing
setup that has drifted fails at once instead of silently repairing itself.

Each bundle id needs its own profile, and a build setting passed on the
`xcodebuild` command line applies to every target at once — a single
`PROVISIONING_PROFILE_SPECIFIER=` would give the extensions the app's profile.
The generated xcconfig looks the profile up per target instead:

```
PARLEY_CI_PROFILE_com_pathors_parley_ios            = parley-ci com.pathors.parley.ios
PARLEY_CI_PROFILE_com_pathors_parley_ios_keyboard   = parley-ci com.pathors.parley.ios.keyboard
PARLEY_CI_PROFILE_com_pathors_parley_ios_activities = parley-ci com.pathors.parley.ios.activities

CODE_SIGN_STYLE = Manual
CODE_SIGN_IDENTITY = Apple Distribution
PROVISIONING_PROFILE_SPECIFIER = $(PARLEY_CI_PROFILE_$(PRODUCT_BUNDLE_IDENTIFIER:identifier))
```

`PRODUCT_BUNDLE_IDENTIFIER` is per-target and `:identifier` rewrites its dots to
underscores, so each target resolves the indirection to its own profile.

**Adding an embedded target means adding its bundle id to `SIGNED_BUNDLES` in
`asc_signing.py`, and registering that id on the developer portal first.**
Nothing derives that list from `project.yml`. An embedded extension with no
profile does not fail politely: the run gets twenty minutes in and then reports
`No profiles for '…' were found`, naming a target whoever reads the log was not
thinking about. The Live Activity widget added the third one in 1.15.

It has to be an xcconfig rather than command-line settings for a second reason:
`project.yml` commits `CODE_SIGN_STYLE: Automatic` as a *target* setting — which
is what you want archiving on your own Mac — and a target setting outranks a
command-line one. `xcodebuild -xcconfig` outranks both (`man xcodebuild`: *"will
override all other settings, including settings passed individually on the
command line"*), so CI overrides the developer default without the developer
default being wrong.

### When Apple will not issue a profile

`POST /v1/profiles` began answering a bare `500` for this team on 2026-09-05 —
five runs across a day, first for the keyboard's bundle id and then for both —
while the developer portal issued the same two profiles by hand without a
complaint. Apple's status page never acknowledged it. The certificate was
valid, the API key authenticated, and both bundle ids were registered; the
create call alone was broken.

So `asc_signing.py install` now looks for a profile it can reuse before it
tries to make one: `IOS_APP_STORE`, `ACTIVE`, bound to the bundle id, and
naming the certificate the run just imported. Creation is still there as the
fallback, so an account with no reusable profile behaves exactly as it did
before and nothing has to be undone when Apple recovers.

A reused profile is never recorded in the state file, which is what `cleanup`
deletes from. That is deliberate: the profiles keeping releases moving are
hand-made, and a cleanup that tidied them away would take the workaround with
it. If you make one by hand, any name will do — the run reads the name back off
the profile rather than assuming its own.

### "Created via API" certificates, and the cap

Before that, the archive step ran with `-allowProvisioningUpdates` and the API
key. On every fresh runner Xcode's cloud signing minted a new `DEVELOPMENT`
certificate named **`Created via API`** and left it behind. They accumulate, and
a team may hold only so many at once. On 2026-08-28 the eleventh one filled the
cap and every run started failing at *Archive* with:

```
error: Choose a certificate to revoke. Your account has reached the maximum
       number of certificates.
error: No profiles for 'com.pathors.parley.ios' were found
```

The second line is a consequence of the first, not a separate problem, and
neither mentions the certificate the run itself created.

If this ever recurs, list the team's certificates and revoke the CI-minted
development ones — never the `Apple Distribution` one in `APPLE_IOS_DIST_P12`,
and never the `DEVELOPER_ID_APPLICATION_G2` the desktop app notarizes with:

```bash
# from a machine holding the App Store Connect API key; auth as asc_signing.py does
GET    /v1/certificates?limit=200      # look for certificateType DEVELOPMENT
                                       #   whose displayName is "Created via API"
DELETE /v1/certificates/{id}           # one call per certificate
```

The archive no longer creates them, so the cap should now only move when a human
moves it.

<details>
<summary>How that identity was created, and how to replace it</summary>

The private key was generated on a developer's Mac and has never left it. Only
the CSR travelled — a CSR carries a public key and a subject line and nothing
else — and the certificate that came back is public by construction, so the
whole exchange can happen in a workflow log on a public repository without
leaking anything. Generating the key on a runner and shipping it out as a build
artifact would have published the signing key to anyone who can read the repo.

To replace it (expiry, or a lost key):

```bash
mkdir -p ~/.parley-signing && cd ~/.parley-signing
openssl genrsa -out distribution.key.pem 2048 && chmod 600 distribution.key.pem
openssl req -new -key distribution.key.pem -out distribution.csr.pem \
  -subj "/CN=Parley distribution/O=SXHVCQXJHZ/C=TW"
```

Hand `distribution.csr.pem` to `POST /v1/certificates` with
`certificateType: DISTRIBUTION` — from a machine that has the App Store Connect
API key, which for this repo means a temporary workflow, since the key exists
only as a secret. Save the returned certificate as `distribution.cert.pem`, then:

```bash
PASS="$(openssl rand -base64 24 | tr -d '\n')"
openssl pkcs12 -export -legacy -inkey distribution.key.pem \
  -in distribution.cert.pem -name "Parley distribution" \
  -out distribution.p12 -passout "pass:$PASS"

security import distribution.p12 -k ~/Library/Keychains/login.keychain-db \
  -P "$PASS" -T /usr/bin/codesign          # this Mac can now sign by hand

base64 -i distribution.p12 | tr -d '\n' | \
  gh secret set APPLE_IOS_DIST_P12 --repo pathorsAI/parley
printf '%s' "$PASS" | \
  gh secret set APPLE_IOS_DIST_P12_PASSWORD --repo pathorsAI/parley
```

`-legacy` is not optional. Without it OpenSSL 3 writes PKCS#12 with AES-256 and
PBKDF2, which `security import` cannot read and reports as a bare exit 1.

Apple caps how many distribution certificates a team may hold at once, so
revoke the old one only after the replacement is proven — and note that
revoking invalidates every profile referencing it, including any on a
colleague's machine.
</details>

Exporting **by hand from a Mac** needs none of the CI machinery: Xcode signed in
to the team, or the `security import` above, puts the identity in the local
keychain. That is how 1.0 through 1.3 actually shipped.

**Build numbers.** Every upload needs a `CFBundleVersion` App Store Connect has
not seen. `xcodegen generate` writes `App/Parley/Info.plist` from
`App/project.yml`, so bump it in **`project.yml`** — editing the plist alone is
overwritten on the next generate — and commit the regenerated plist with it.
All three targets carry the number and they must move together. To re-upload without
a commit, run the workflow manually with the `build_number` input.

**Building by hand is still a first-class path**, and it is how 1.0 through 1.3
actually shipped. A Mac with the team's Apple ID signed into Xcode already holds
the distribution identity in its keychain, so none of the certificate machinery
above applies: archive, export, upload. Reach for this whenever CI is in the way
rather than waiting on it.

<details>
<summary>Building and uploading by hand</summary>

Archive and export an `.ipa`, signing through the Xcode account rather than an
API key:

```bash
cd ios/App
xcodegen generate
xcodebuild -project Parley.xcodeproj -scheme Parley -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath build/Parley.xcarchive -allowProvisioningUpdates archive
xcodebuild -exportArchive -archivePath build/Parley.xcarchive \
  -exportOptionsPlist ExportOptions.plist -exportPath build/export \
  -allowProvisioningUpdates
```

`ExportOptions.plist` declares no `destination`, so that second command only
writes `build/export/Parley.ipa` — it does **not** upload, whatever the export
log's talk of App Store Connect suggests. Uploading needs a copy of the plist
with `destination` set to `upload`:

```bash
sed 's|<key>uploadSymbols</key>|<key>destination</key><string>upload</string><key>uploadSymbols</key>|' \
  ExportOptions.plist > /tmp/UploadOptions.plist
xcodebuild -exportArchive -archivePath build/Parley.xcarchive \
  -exportOptionsPlist /tmp/UploadOptions.plist -exportPath build/upload \
  -allowProvisioningUpdates
```

That re-signs and uploads in one step, ending in `Upload succeeded`. The build
then processes in App Store Connect for a few minutes to a few hours before it
can be attached to a version.

Keep `build/Parley.xcarchive` until the release is out. It holds the dSYMs, and
a hand-built upload has no CI run holding them for you.
</details>

## Store metadata

The canonical submission copy, privacy answers, review notes, and screenshots
live in [`AppStore/`](AppStore/README.md), which has the ordered Connect
checklist. Do not duplicate field values here and do not copy reviewer
credentials into the repository.

Two things in that checklist are easy to skip and expensive to skip:

- **English (U.S.) is the primary locale.** It is what every region without its
  own localization sees. Connect restricts when primary language can change, so
  it goes first.
- **Screenshots are per-locale**, `AppStore/screenshots/en-US/` and
  `zh-Hant/`, 1320×2868 (the 6.9-inch slot). Regenerate with
  [`AppStore/capture-screenshots.sh`](AppStore/capture-screenshots.sh) whenever
  the UI moves; it fails rather than shipping a blank or mis-sized frame.

## Submitting to the App Store from CI

The part of the submission that lives in this repository is pushed by a workflow
rather than retyped. [`ios-store-submit.yml`](../.github/workflows/ios-store-submit.yml)
runs [`.github/scripts/asc_submit.py`](../.github/scripts/asc_submit.py) against
the App Store Connect API and does six things, then optionally a seventh:

| Step | What it does |
| --- | --- |
| 1 | resolves the app by bundle id |
| 2 | finds or creates the App Store version — or renames the one already waiting, when asked to — refusing one Apple has taken out of our hands |
| 3 | attaches the TestFlight build, waiting up to 30 minutes if it is still processing |
| 4 | sets **What's New** in both locales, generated from the `announcements/` note whose `ships.ios` is this version |
| 5 | replaces the **6.9-inch screenshot set** in both locales from `AppStore/screenshots/` — or leaves it alone when Connect already holds the same files (md5 `sourceFileChecksum`), in the same order, all `COMPLETE` |
| 6 | answers **export compliance** on the build — `usesNonExemptEncryption = false`, because the app speaks only HTTPS |
| 7 | creates a review submission and submits it — **skipped in a dry run** |

```bash
# dry run: writes 1–6 to Connect, submits nothing
gh workflow run "iOS store submission" -f version=1.12 -f build=23 -f dry_run=true

# the real thing, once the version reads right in Connect
gh workflow run "iOS store submission" -f version=1.12 -f build=23 -f dry_run=false
```

`dry_run` defaults to `true`, and step 7 is the only thing it skips. That is the
point: a dry run leaves the version in Connect in exactly the state it would be
submitted in, so the product page can be read before anybody commits to it.
Steps 1–6 are idempotent — re-running re-attaches the same build, overwrites the
same text, and leaves an unchanged screenshot set where it is — and step 7 is
the one door that does not open twice.

**Why an unchanged set is left alone.** Apple hangs processing an identical file
re-uploaded shortly after a previous upload of it. On 2026-11-10, submitting 1.37
(build 55) failed three times with `<file> was still UPLOAD_COMPLETE after 900s`:
once on a dry run right after a failed run, once on the real submit three minutes
after a successful dry run. The same run went through when started an hour later.
A dry run followed by the real run is the designed flow, so replacing the set
every time tripped this on every release whose screenshots had not changed. Step
5 now compares the set in Connect with the PNGs first and prints
`already holds these N screenshots, all COMPLETE — leaving it alone` when they
match. Anything different — one regenerated frame, a new order, a missing frame,
an asset not `COMPLETE` — still deletes and re-uploads the whole set. If a run
that *does* change screenshots hits the hang, wait an hour before re-running.

`release_type` is `AFTER_APPROVAL` by default, meaning Apple releases the version
as soon as it passes review. Pass `MANUAL` to hold it.

It authenticates with the same `APPLE_API_KEY` / `APPLE_API_ISSUER` /
`APPLE_API_KEY_CONTENT` secrets as the release workflow, with the same ES256 JWT
as `asc_signing.py`. Those secrets are the whole reason this is a workflow and
not a script you can run: **there is no local path**, because the key exists
nowhere outside GitHub. It is also why the unit tests
([`test_asc_submit.py`](../.github/scripts/test_asc_submit.py)) run in this
workflow rather than in `ci.yml`, which ignores `ios/**` entirely — they need no
network and no secrets, and they cover the failures a dry run cannot reveal: the
What's New coming from the wrong version's note, screenshots uploading in
an order nobody chose, a version already in review being patched instead of
refused, and every branch of the rename described below.

**What it will not do, and what that leaves you.** The script sets `whatsNew` and
nothing else on the localization unless it is given `--sync-metadata`, which the
workflow deliberately does not pass. Description, keywords, and promotional text
are the copy people argue about; they are reviewed in Connect against the
rendered page, not pushed blind from a Markdown table. It will not rename an
existing version unless `rename_editable_version` says so, and if two versions
are somehow editable it refuses rather than picks. Also still manual: the **App
Privacy** label, **pricing and availability**, and **App Review Information**
with the reviewer account — see [`AppStore/README.md`](AppStore/README.md).

**Order matters.** The build has to be in TestFlight and finished processing
before there is anything to attach, so this runs after `ios-release.yml`, not
instead of it. And the version must be editable: a version in
`WAITING_FOR_REVIEW`, `IN_REVIEW`, or `READY_FOR_SALE` stops the run with a
message saying so rather than failing somewhere in the middle. Cancel the review
submission in Connect first, or submit the next version.

**Write the release notes first.** What's New comes from `announcements/` —
the note whose `ships.ios` is exactly this version (see
[`announcements/README.md`](../announcements/README.md)), the same note the app
pops up after the update. The script renders it with `node scripts/rnk/rnk.mjs
text announcements --platform ios --version {version} --format appstore`
(`--locale en` for en-US, `--locale zh-Hant` for zh-Hant; `bun` stands in when
there is no `node`) before it touches Connect, and refuses to run if no note
ships in this version — a version must never go to review carrying the previous
release's notes. Check the text locally with the same command. The old
`## What's New — {version}` sections in `AppStore/metadata/*.md` are no longer
read.

### One pending version at a time

App Store Connect allows exactly **one** version in an editable state
(`PREPARE_FOR_SUBMISSION`, `DEVELOPER_REJECTED`, `REJECTED`,
`METADATA_REJECTED`, `INVALID_BINARY`). So if a version was prepared and never
submitted — 1.14 sat there while the store stayed on 1.13 — the next release
cannot be created at all, and step 2 fails like this:

```
2. App Store version 1.15
  no 1.15 yet — creating it, releaseType AFTER_APPROVAL
POST https://api.appstoreconnect.apple.com/v1/appStoreVersions → 409
  [409 ENTITY_ERROR.RELATIONSHIP.INVALID] The provided entity includes a relationship with an invalid value
      You cannot create a new version of the App in the current state.
      source: {'pointer': '/data/relationships/app'}
```

**That pointer is a red herring.** `/data/relationships/app` reads as "the app id
is wrong"; the app id is fine, and the version actually in the way is not named
anywhere in Apple's response. The script now recognises this one 409 and re-raises
it with the pending version's number, id and state, plus Apple's original text
underneath — but the message above is what the run that predates the fix left in
the log, which is why it is quoted here in full.

The fix a human performs in the Connect web form is one field: change the waiting
version's number from 1.14 to 1.15 and carry on. `rename_editable_version` is
that field, and it exists because the API key is a GitHub secret — there is no
machine outside CI that can change it:

```bash
# 1.15 does not exist and 1.14 is sitting in PREPARE_FOR_SUBMISSION:
# rename 1.14 to 1.15 and prepare it as this release
gh workflow run "iOS store submission" -f version=1.15 -f build=27 \
  -f rename_editable_version=true -f dry_run=true
```

It is off by default and only ever acts when the requested version does not exist
yet — a version that is already there is found, not renamed. If nothing is
editable it creates the version as usual. If *two* versions are editable it stops
and lists them, because picking one could rename a version somebody else is
preparing and then submit it. Release notes still come from the note with
`ships.ios = 1.15`, so write it for the number you are renaming **to**.

## Before submission

Run on a real device, not only the simulator. Nothing below is covered by the
unit tests.

**Account and recording**

- [ ] Hosted email/password, Google, and Apple sign-in end-to-end.
- [ ] Microphone permission denial, and recovery after granting it in Settings.
- [ ] Background and lock-screen recording survives; a phone call interrupts and
      resumes cleanly.
- [ ] Network dropped mid-recording → the finished recording queues, and
      Settings → Sync retries it successfully.
- [ ] Import an audio file (Files, iCloud Drive, and a share from another app):
      it decodes, transcribes, and appears in Library. Try one long enough to
      matter — an hour — and confirm the app is not jetsam-killed mid-decode.
- [ ] Personal folders, organization share/move, and account deletion.

**Voice keyboard (new in 1.1)**

- [ ] Adding the keyboard in Settings → General → Keyboard, then enabling Full
      Access.
- [ ] **With Full Access off**, the keyboard still shows the explanation and a
      working key row (globe, space, return, delete) — never a dead rectangle.
      This is what guideline 4.4.1 review looks at.
- [ ] Mic button → Parley records → the transcript types into the field you
      started from, in a third-party app (Notes, Messages, Mail).
- [ ] The Action Button intent starts dictation without bringing Parley forward.
- [ ] A session left running counts down its last 30 seconds in the keyboard
      ("Stops in 25 s"), stops itself at the ten-minute cap, types what was said,
      and says "Single dictation limit reached (10 min)".
- [ ] With Wi-Fi and cellular cut mid-dictation, the words said before the cut
      are typed once the reconnect gives up, with "Connection lost — inserted
      what was transcribed", and the next tap starts without opening Parley.

**Localization**

- [ ] The app in both languages, switched via Settings → Parley → Language: no
      English leaking into the Chinese build, no clipped or wrapped rows.
- [ ] The keyboard's name in the system keyboard list is localized.

**Public surfaces**

- [ ] `https://parley.tw/privacy/` and `https://parley.tw/support/` load over
      HTTPS, and the support page covers iOS in both languages.

**Then**

- [ ] Assign the processed TestFlight build and submit only after the above.
