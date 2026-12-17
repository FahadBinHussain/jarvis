/**
 * Bundled checklist fallback -- DISPLAY ONLY, and STALE BY DESIGN.
 *
 * This is Wopr's src/data/checklists-seed.json as it stood on Dec 3.
 * His Dec 4 edits live in the Supabase tables only, so this copy is
 * already out of date and it NEVER gets written back: the port reads
 * the live tables, and the api has no re-seed path at all. The
 * ChecklistsSection uses this only when the cloud does not answer,
 * with a loud banner saying so, and edits made on it stay in a local
 * draft in this browser -- they are never PUT to the cloud, because
 * a PUT of this stale copy would clobber the live Dec 4 edits.
 */

import type { ChecklistCollection } from '../checklists';

export const CHECKLISTS_SEED: ChecklistCollection = {
  "checklists": [
    {
      "id": "android-app",
      "name": "Android app checklist",
      "nodes": [
        {
          "children": [
            {
              "children": [],
              "done": false,
              "id": "ota-1",
              "label": "Manifest endpoint GET /api/app-release: versionName, versionCode, minSupportedVersionCode, sizeBytes, sha256, downloadUrl, per-ABI entries when split"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-2",
              "label": "SHA-256 verified download"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-3",
              "label": "PackageInstaller.Session install, user action REQUIRED (silent install is impossible for a sideloaded app — never set USER_ACTION_NOT_REQUIRED)"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-4",
              "label": "Client sends X-App-Client + X-App-Version (+ X-App-Abi when split) on every request"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-5",
              "label": "Server gates writes only (orders, payments, credential/account mutations); GETs, auth and /api/app-release stay open so a stale client can still update"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-6",
              "label": "minSupportedVersionCode is carried over from the previous floor, raised only by explicit edit or -PforceUpdateFloor; clamp it to the published build on both the build script and the server"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-7",
              "label": "Per-ABI floors when split; an unknown ABI is judged against the highest floor"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-8",
              "label": "Flexible (skippable) updates by default; immediate (blocking) only when the floor is deliberately raised"
            },
            {
              "children": [],
              "done": false,
              "id": "ota-9",
              "label": "The in-app dialog is UX only — the API refusing the old build is the actual control"
            }
          ],
          "done": false,
          "id": "ota",
          "label": "OTA updates"
        },
        {
          "children": [
            {
              "children": [],
              "done": false,
              "id": "user-data-1",
              "label": "Document exactly what is collected and why, per data type"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-2",
              "label": "Explicit user consent / opt-in before collection starts"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-3",
              "label": "Nothing collected while signed out"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-4",
              "label": "Upload in chunks, on a schedule or on demand — never continuous streaming"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-5",
              "label": "Failed uploads retry; server rejects quarantine on device and replay later — never silently drop data"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-6",
              "label": "Retention policy defined: what lives how long"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-7",
              "label": "User can delete their data (purge), and who can purge whom is access-controlled"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-8",
              "label": "Encryption in transit (TLS) and at rest"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-9",
              "label": "Server-side access control: who can read whose data"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-10",
              "label": "No third-party sharing without disclosure; no analytics or training use without consent"
            },
            {
              "children": [],
              "done": false,
              "id": "user-data-11",
              "label": "Export on request: the user can take their data out"
            }
          ],
          "done": false,
          "id": "user-data",
          "label": "User data collection"
        }
      ]
    }
  ]
};
