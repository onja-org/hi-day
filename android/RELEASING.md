# Releasing the Android app

This guide is for shipping Hi Day to Google Play. Most releases need only [Every release](#every-release). The rest is for the first upload, or for when something changes.

## How signing works

Play gets an App Bundle (`.aab`) signed with our **upload key**. Google keeps the key that signs the app on people's phones (Play App Signing) and re-signs each bundle with it. That means a lost upload key can be replaced without breaking updates. It takes a few days, though, so keep the key safe.

The upload key is never in the repo. It is a `.jks` file and a properties file next to it:

```properties
storeFile=/home/you/keys/hiday-upload.jks
storePassword=…
keyAlias=hiday-upload
keyPassword=…
```

The build finds the properties file in this order:

1. `-Phiday.uploadKey=<file>`
2. the `HIDAY_UPLOAD_KEY` environment variable
3. `~/keys/hiday-upload.properties`

If it finds none, the release build comes out unsigned. Both files are in the team's password manager. To release from a new computer, copy them into `~/keys/`.

## Every release

1. Raise `versionCode` by one in `app/build.gradle.kts`. Play refuses a number it has seen before. Set `versionName` to the version people should see, such as `0.2.0`.
2. Build and test the bundle:

   ```sh
   cd android
   ./gradlew :app:testReleaseUnitTest :app:bundleRelease
   keytool -printcert -jarfile app/build/outputs/bundle/release/app-release.aab
   ```

   `keytool` should show `Owner: CN=Hi Day Android upload key, O=Onja`. Anything else means the wrong key, or no key at all.
3. Optional, to try the exact release build on a phone or emulator: run `./gradlew :app:assembleRelease`, then `adb install app/build/outputs/apk/release/app-release.apk`. A debug build installed on the same phone has to be uninstalled first, because the two are signed differently.
4. In Play Console, open Hi Day, then **Test and release → Production → Create new release**. Upload `app/build/outputs/bundle/release/app-release.aab`, write a line or two of release notes, and send it for review.
5. Commit the version change.

Google reviews every update, usually within a day or two. A rejection email says what to fix.

If a release changes what the app collects or which permissions it asks for, update [Data safety](#data-safety) and the privacy policy in the same release.

## Before the first release

These only needed doing once. They're written down for when something changes.

**Play Console.** Hi Day is published under Onja's organisation developer account, so it can go to Production without a closed test. Google has no way to create the app or send its first upload except through Play Console. That first time, accept **Let Google manage and protect your app signing key**.

**Store listing.** It needs:
- an icon at 512 × 512;
- a feature graphic at 1024 × 500;
- at least two phone screenshots.

  Play rejects a screenshot whose long side is more than twice its short side, so a Pixel 9 Pro's full-screen capture is too tall. Use an emulator set to 1080 × 1920:

  ```sh
  adb shell wm size 1080x1920
  adb shell wm density 420
  ```

  Undo it with `adb shell wm size reset` and `adb shell wm density reset`.

**App content page.** Every item there has to be filled in before Play accepts a release:
- **Privacy policy:** https://hiday.io/privacy, from the `hiday-website` repo.
- **App access:** choose "All or some functionality is restricted" and give the reviewer account (see below), with these steps: *"Tap Log in. The browser opens Hi Day's website: sign in with the details above, then tap Approve. The app opens signed in. Tap a project to start the timer."*
- **Ads:** none.
- **Target audience:** 18 and over. It's a workplace tool.
- **Content rating:** answer the questionnaire. Hi Day has no violence, gambling or chat.
- **Data safety:** see [Data safety](#data-safety) below.

**Reviewer account.** Google's reviewers sign in with a real account on production. It's in the password manager as "Google Play reviewer". Its organisation has projects turned on and a few projects and tasks to try, with location, screenshots and summary emails off. It must not use two-step login. Its organisation number must be listed in the backend's `BILLING_FREE_ORGANISATION_IDS` on Railway (comma-separated, then redeploy), or the trial runs out and the next review fails at sign-in.

## Data safety

What the app sends, checked against the code. Keep this in step with it.

- **Shared with third parties:** none. **Encrypted in transit:** yes.
- **Location (precise and approximate):** one fix when a timer starts or stops, only when the organisation turns location on. Asked "while using the app", and can be refused. Used for app functionality.
- **Name and email address:** from the account. Used for app functionality and account management.
- **Other user-generated content:** time entries, meaning the project, task, and start and stop times. Used for app functionality.
- **Device or other IDs:** a hashed install ID, the phone's model, its Android version and the app version, so the phone can be listed on the Devices page. Used for app functionality and account management.

The app has no ads, analytics or crash reporting, and no background location.

## If the upload key is lost

Make a new key with `keytool`, as the original was made:

```sh
keytool -genkeypair -keystore hiday-upload.jks -storetype PKCS12 -alias hiday-upload \
  -keyalg RSA -keysize 4096 -validity 10950 -dname "CN=Hi Day Android upload key, O=Onja"
```

Then ask for an upload key reset under **Test and release → App integrity → App signing**. Google switches to the new key after a few days, and nothing changes for people who already have the app.
