# Drive Importer for umbrelOS

A home-screen app that finds apps on external drives and connects them in place. App data is never copied, moved or changed by the importer.

This is an unofficial community app. It is not made or reviewed by Umbrel.

## Install

1. In Umbrel, open the App Store, then the menu at the top right, and choose **Community App Stores**.
2. Add `https://github.com/connecttasleem-bit/umbrel-drive-importer.git`
3. Open the Drive Importer store and install Drive Importer.

## Use

1. Open Drive Importer and sign in with your Umbrel password. It is kept only long enough to sign in. The session lives in memory and ends after 30 idle minutes.
2. Check the list. Genuine-looking apps are already ticked.
3. Select **Connect**.

Umbrel downloads each app's program to its internal disk. The app's data stays on the drive.

## How it works

Before installing an app, it writes `/Apps/<id>/settings.yml` with the app's folder on the drive. umbrelOS 2.0.1 keeps that file during install, so the app starts on the existing data. This is not a documented umbrelOS feature, so test it again after major umbrelOS updates.

## Limits

- **Uninstalling a connected app deletes its data on the drive.** umbrelOS does this, not the importer.
- Only ext4 drives, and only apps umbrelOS can run from a drive (280 when this was built).
- Settings umbrelOS kept on an old internal disk, such as custom environment variables, are not on the drive and cannot be recovered.
- A newer app version may upgrade its data the first time it starts.
- Restart Umbrel once after connecting. Until then, Files does not protect the connected folders.

## Develop

- Test: `node --test test/*.test.mjs`
- Refresh the supported app list: `node tools/update-known-apps.mjs <umbrel-apps checkout>`
- To release a change, raise `version` in `drive-importer/umbrel-app.yml`.

umbrelOS installs apps from a git repository, with this folder as its root. App code is in `hooks/` because umbrelOS copies that folder during app updates.
