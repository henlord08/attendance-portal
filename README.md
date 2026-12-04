# BansalanCoop Staff Attendance

Assigned operators use the attendance page to record check-ins on behalf of staff. The admin portal at `/admin` requires a Firebase Authentication account with the `admin` claim.

## Local preview on Windows

In PowerShell, from this project folder:

```powershell
npm ci
npm test
$env:ATTENDANCE_DEMO = '1'
npm start
```

Open [staff check-in](http://127.0.0.1:3000/) and select **Open demo check-in**. Search for **Alex Rivera** to test recording attendance. Use **Open demo admin** in the [admin portal](http://127.0.0.1:3000/admin). The preview binds to this computer and resets its sample data when it restarts. Clear `ATTENDANCE_DEMO` in the same PowerShell session before running the Firebase-backed server.

## Event workflow

1. In **Events**, create a draft with the event name, date, and optional venue. Dates and check-in times in the portal are Philippine time.
2. In **Events**, select **Operators** for a draft or **Manage operators** for the open event. Assign each Audit Department operator by individual email address. First-time operators select **Set or reset password** on the check-in page, sign in, and verify their email if prompted.
3. Open the event when attendance begins. The operator signs in, confirms the attendee is present, searches for their name, and selects **Check in**. Each staff record can check in once per event. New check-ins identify the operator in the attendance report.
4. Review check-ins or download the event CSV from **Attendance**. Select **Close event** when check-in ends. Closed events remain available in the event picker and retain their CSV exports.
5. Assign operators to the next event and open it when ready. Earlier attendance that predates events is available under **Legacy attendance**.

The portal supports one open event at a time. Operator access is specific to the assigned event. An administrator can revoke access in **Manage operators** and can also record check-ins using an administrator account.

## Import the HR roster

Use **Staff roster** to select the approved UTF-8 CSV and preview the proposed changes. Review new, updated, unchanged, and invalid rows. Fix file errors and repeat the preview before confirming the import.

```csv
NO.,Last Name,First Name,DIVISION
1,Employee,Sample,Member Services
```

The `NO.` column is optional list numbering. When it contains numbered entries, the import uses those rows. A file supports up to 350 staff records. The preview matches staff by name and uses division or branch to distinguish staff who share a name. Resolve repeated or incomplete rows before applying the update. Staff absent from the imported file stay in the directory. Attendance history keeps the name and organizational details captured at check-in.

## Firebase and Render setup

- Keep server credentials in Render environment settings. Configure `FIREBASE_SERVICE_ACCOUNT_JSON` with the service-account JSON, or use `FIREBASE_SERVICE_ACCOUNT_PATH` pointing to a Render Secret File. The server also recognizes the existing secret named `service-account-key.json` and Google Application Default Credentials.
- Register a Firebase web app in the same project and set `FIREBASE_WEB_CONFIG` to a JSON object with its `apiKey`, `authDomain`, and `projectId`. In Firebase Authentication, enable the Email/Password provider and authorize the staging and production Render domains. Leave `ATTENDANCE_DEMO` unset on Render.
- Set `ATTENDANCE_SELECTION_SECRET` to a random secret shared by the instances of the same Render service. This keeps a selected name valid if the staff member's check-in goes to a different instance.
- Create each administrator account in Firebase Authentication. From a trusted terminal configured for the intended Firebase project, grant the role by Firebase Auth UID. Have the administrator sign in again to pick up a new role.

  ```powershell
  npm run admin:role -- grant FIREBASE_AUTH_UID
  npm run admin:role -- revoke FIREBASE_AUTH_UID
  ```

- Render can use `npm ci` as the build command and `npm start` as the start command. `node server.js` is also supported. Review the environment and linked branch in Render before changing production settings.

## Rollout plan

1. **Stage the upgrade.** Deploy the enhancement branch to a separate Render service and Firebase project. Exercise phone check-in, duplicate submissions, administrator access, event closure and reopening for a new event, historical exports, and roster preview. Keep the staging and live Firebase credentials separate.
2. **Prepare production.** Back up Firestore and review its client security rules. The old server serves the project directory and has unauthenticated roster and attendance endpoints. Verify how the old service mounted its credentials and rotate the Firebase service-account key during cutover if it was in the served directory. Review access to earlier commits containing the old staff CSV. Store any approved HR file outside the Git directory.
3. **Deploy between events.** Set the Firebase web configuration and provision the first administrator, then merge the verified branch when the team is ready for Render to deploy. Sign in at `/admin`, confirm the legacy attendance export, and check the first event. The app starts with check-in closed until an admin explicitly opens an event. The Firebase adapter reads existing `staff` and `attendance` data and stores new events and check-ins in `events` and approved roster changes in `employeeRoster`.
4. **Update the roster when HR issues a new list.** Preview and confirm the approved full names and divisions from the admin portal. Compare the imported totals with HR's list and check that staff with similar names are easy to distinguish.

References: [Firebase custom claims](https://firebase.google.com/docs/auth/admin/custom-claims), [Render environment variables and secret files](https://render.com/docs/configure-environment-variables), and [Render automatic deploys](https://render.com/docs/deploys).
