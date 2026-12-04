const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../server');
const { createDemoStore } = require('../lib/demo-store');

const fixtureAdmin = 'fixture-admin-token';
const fixtureStaff = 'fixture-staff-token';
const fixtureOperator = 'fixture-operator-token';
const fixtureUnverified = 'fixture-unverified-token';
const fixtureSecond = 'fixture-second-operator-token';

function adminRequest(request) {
    return (path, method = 'GET', body) => request(`/api/admin${path}`, { method, body, token: fixtureAdmin });
}

async function startApp(context, options = {}) {
    const store = createDemoStore({ now: () => new Date('2026-12-03T01:00:00Z') });
    const app = createApp({
        store,
        verifyToken: async token => {
            if (token === fixtureAdmin) return { uid: 'admin-1', name: 'Test Admin', email: 'admin@example.test', admin: true };
            if (token === fixtureStaff) return { uid: 'staff-1', name: 'Test Staff', admin: false };
            if (token === fixtureOperator || token === fixtureUnverified) {
                return { uid: 'audit-1', email: 'audit.one@example.test', email_verified: token === fixtureOperator };
            }
            if (token === fixtureSecond) return { uid: 'audit-2', email: 'audit.two@example.test', email_verified: true };
            throw new Error('Invalid test token');
        },
        findOrCreateOperator: async email => ({ uid: email === 'audit.one@example.test' ? 'audit-1' : 'audit-2', email }),
        ...options,
    });
    const server = app.listen(0, '127.0.0.1');
    context.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    return (path, { method = 'GET', body, token } = {}) => {
        const headers = new Headers();
        if (token) headers.set('authorization', `Bearer ${token}`);
        if (body !== undefined) headers.set('content-type', 'application/json');
        return fetch(`${baseUrl}${path}`, { method, headers, body: JSON.stringify(body) });
    };
}

test('protects admin reads and writes and serves files only from the public directory', async context => {
    const request = await startApp(context);
    const adminPaths = [
        ['/api/admin/session', 'GET'],
        ['/api/admin/events', 'GET'],
        ['/api/admin/events', 'POST'],
        ['/api/admin/events/demo-staff-assembly/close', 'POST'],
        ['/api/admin/events/demo-staff-assembly/operators', 'GET'],
        ['/api/admin/events/demo-staff-assembly/operators', 'POST'],
        ['/api/admin/events/demo-staff-assembly/operators/audit-1', 'DELETE'],
        ['/api/admin/events/legacy/attendance', 'GET'],
        ['/api/admin/events/demo-staff-assembly/attendance', 'POST'],
        ['/api/admin/events/demo-staff-assembly/attendance/000101', 'PATCH'],
        ['/api/admin/events/demo-staff-assembly/attendance/000101', 'DELETE'],
        ['/api/admin/events/legacy/export', 'GET'],
        ['/api/admin/staff', 'GET'],
        ['/api/admin/staff', 'POST'],
        ['/api/admin/staff/000101', 'PATCH'],
        ['/api/admin/staff/000101', 'DELETE'],
        ['/api/admin/staff/000101/restore', 'POST'],
        ['/api/admin/staff/preview', 'POST'],
        ['/api/admin/staff/import', 'POST'],
    ];
    await Promise.all(adminPaths.flatMap(([path, method]) => [
        request(path, { method }).then(response => assert.equal(response.status, 401, `${method} ${path}`)),
        request(path, { method, token: fixtureStaff }).then(response => assert.equal(response.status, 403, `${method} ${path}`)),
    ]));

    for (const path of ['/api/staff', '/api/export', '/staff.csv', '/service-account-key.json', '/server.js']) {
        assert.equal((await request(path)).status, 404, path);
    }
    const spoofedDemoToken = await request('/api/admin/session', { token: 'attendance-demo-admin' });
    assert.equal(spoofedDemoToken.status, 401);
    const session = await request('/api/admin/session', { token: fixtureAdmin });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).email, 'admin@example.test');
});

test('requires a name query and returns branch matches without employee IDs', async context => {
    const request = await startApp(context);
    const { event } = await (await request('/api/event', { token: fixtureAdmin })).json();
    const search = query => request('/api/staff/search', { method: 'POST', token: fixtureAdmin, body: { eventId: event.id, query } });
    assert.equal((await request('/api/staff/search')).status, 404);
    assert.equal((await search('')).status, 400);
    assert.equal((await search('a')).status, 400);
    assert.deepEqual(await (await search('000101')).json(), { matches: [] });
    assert.deepEqual(await (await search('Unknown staff')).json(), { matches: [] });

    const response = await search('alex rivera');
    assert.equal(response.status, 200);
    const { matches } = await response.json();
    assert.deepEqual(matches.map(match => match.branch).sort(), ['Main Office', 'North Branch']);
    assert.equal(new Set(matches.map(match => match.staffKey)).size, 2);
    for (const match of matches) {
        assert.deepEqual(Object.keys(match).sort(), ['branch', 'division', 'position', 'staffKey', 'staffName']);
        assert.equal(match.staffName, 'Alex Rivera');
        assert.notEqual(match.staffKey, '000101');
        assert.notEqual(match.staffKey, '000104');
    }
});

test('limits check-in to verified users assigned to the active event and enforces revocation', async context => {
    const request = await startApp(context);
    const admin = adminRequest(request);
    const session = token => request('/api/event', { token });
    const { event } = await (await session(fixtureAdmin)).json();
    const path = `/events/${event.id}`;
    const search = (token, eventId = event.id) => request('/api/staff/search', {
        method: 'POST', token, body: { eventId, query: 'Alex Rivera' },
    });
    const submit = (token, staffKey) => request('/api/attend', {
        method: 'POST', token, body: { eventId: event.id, staffKey },
    });
    assert.equal((await session()).status, 401);
    assert.equal((await search()).status, 401);
    assert.equal((await submit()).status, 401);
    assert.equal((await session(fixtureOperator)).status, 403);
    assert.equal((await search(fixtureOperator)).status, 403);

    for (const email of ['audit.one@example.test', 'audit.two@example.test']) {
        assert.equal((await admin(`${path}/operators`, 'POST', { email })).status, 201);
    }
    assert.equal((await (await admin(`${path}/operators`)).json()).operators.length, 2);
    assert.equal((await (await session(fixtureUnverified)).json()).code, 'EMAIL_VERIFICATION_REQUIRED');
    assert.equal((await search(fixtureUnverified)).status, 403);
    assert.equal((await session(fixtureOperator)).status, 200);
    const { matches } = await (await search(fixtureOperator)).json();
    assert.equal((await submit(fixtureSecond, matches[0].staffKey)).status, 400);
    assert.equal((await submit(fixtureOperator, matches[0].staffKey)).status, 201);
    const { records } = await (await admin(`${path}/attendance`)).json();
    assert.equal(records[0].checkedInBy, 'audit-1');
    assert.equal(records[0].checkedInByEmail, 'audit.one@example.test');

    assert.equal((await admin(`${path}/operators/audit-1`, 'DELETE')).status, 204);
    assert.equal((await session(fixtureOperator)).status, 403);
    assert.equal((await submit(fixtureOperator, matches[1].staffKey)).status, 403);
    assert.equal((await search(fixtureOperator)).status, 403);
    assert.equal((await search(fixtureSecond)).status, 200);

    const { event: next } = await (await admin('/events', 'POST', { name: 'Next event' })).json();
    assert.equal((await admin(`${path}/close`, 'POST')).status, 200);
    assert.equal((await admin(`/events/${next.id}/open`, 'POST')).status, 200);
    assert.equal((await search(fixtureSecond, next.id)).status, 403);
    assert.equal((await search(fixtureAdmin, next.id)).status, 200);
});

test('manages manual check-ins with duplicate and stale-edit protection, including archived records', async context => {
    const admin = adminRequest(await startApp(context));
    const path = '/events/demo-staff-assembly/attendance';
    const input = {
        employeeId: '000101', staffName: 'Alex Rivera', branch: 'Main Office', division: 'Member Relations',
        timestamp: '2026-12-03T15:15:40+08:00',
    };
    const results = await Promise.all([admin(path, 'POST', input), admin(path, 'POST', input)]);
    assert.deepEqual(results.map(response => response.status).sort(), [201, 409]);
    const { record } = await results.find(response => response.status === 201).json();
    assert.equal(record.timestamp, '2026-12-03T07:15:40.000Z');
    const recordPath = `${path}/${record.id}`;
    const edit = await admin(recordPath, 'PATCH', { ...input, employeeId: '', division: 'Training', revision: record.revision });
    assert.equal(edit.status, 200);
    const updated = (await edit.json()).record;
    assert.equal(updated.division, 'Training');
    assert.equal(updated.employeeId, '000101');
    assert.equal((await admin(recordPath, 'DELETE', { revision: record.revision })).status, 409);
    const moved = await admin(recordPath, 'PATCH', { ...input, employeeId: '000104', branch: 'North Branch', revision: updated.revision });
    assert.equal(moved.status, 200);
    const movedRecord = (await moved.json()).record;
    assert.equal(movedRecord.employeeId, '000104');
    assert.equal((await (await admin(path)).json()).records.length, 1);
    assert.match(await (await admin('/events/demo-staff-assembly/export')).text(), /North Branch/);
    assert.equal((await admin(`${path}/${movedRecord.id}`, 'DELETE', { revision: movedRecord.revision })).status, 204);
    assert.deepEqual((await (await admin(path)).json()).records, []);

    const legacyPath = '/events/legacy/attendance';
    assert.equal((await admin(legacyPath, 'POST', input)).status, 409);
    const [legacy] = (await (await admin(legacyPath)).json()).records;
    const legacyEdit = await admin(`${legacyPath}/${legacy.id}`, 'PATCH', {
        ...legacy, employeeId: '', staffName: 'Corrected archive name',
    });
    assert.equal(legacyEdit.status, 200);
    const corrected = (await legacyEdit.json()).record;
    assert.equal(corrected.staffName, 'Corrected archive name');
    assert.equal((await admin(`${legacyPath}/${legacy.id}`, 'DELETE', { revision: corrected.revision })).status, 204);
});

test('manages staff without losing history or reactivating removed staff on import', async context => {
    const request = await startApp(context);
    const admin = adminRequest(request);
    const { event } = await (await request('/api/event', { token: fixtureAdmin })).json();
    const search = async query => (await (await request('/api/staff/search', {
        method: 'POST', token: fixtureAdmin, body: { eventId: event.id, query },
    })).json()).matches;
    const input = { staffName: 'Rene Sample', division: 'Training', branch: 'Main Office', position: '' };
    const response = await admin('/staff', 'POST', input);
    assert.equal(response.status, 201);
    const { staff } = await response.json();
    const path = `/staff/${staff.employeeId}`;
    assert.equal((await admin('/staff', 'POST', input)).status, 409);
    const [match] = await search('Rene Sample');
    assert.equal(match.division, 'Training');
    assert.equal((await request('/api/attend', { method: 'POST', token: fixtureAdmin, body: { eventId: event.id, staffKey: match.staffKey } })).status, 201);

    const edited = await admin(path, 'PATCH', { ...input, division: 'Programs', revision: staff.revision });
    assert.equal(edited.status, 200);
    const latest = (await edited.json()).staff;
    assert.equal((await admin(path, 'DELETE', { revision: staff.revision })).status, 409);
    assert.equal((await admin(path, 'DELETE', { revision: latest.revision })).status, 204);
    assert.deepEqual(await search('Rene Sample'), []);
    const [snapshot] = (await (await admin(`/events/${event.id}/attendance`)).json()).records;
    assert.equal(snapshot.division, 'Training');

    const csv = `employee_id,staff_name,division,branch\n${staff.employeeId},Rene Sample,Programs,New Branch`;
    const preview = await (await admin('/staff/preview', 'POST', { csv })).json();
    assert.equal(preview.summary.update, 1);
    assert.equal((await admin('/staff/import', 'POST', { csv, revision: preview.revision })).status, 200);
    assert.deepEqual(await search('Rene Sample'), []);
    const archived = (await (await admin('/staff')).json()).staff.find(row => row.employeeId === staff.employeeId);
    assert.equal(archived.branch, 'New Branch');
    assert.equal(archived.active, false);
    assert.equal((await admin(`${path}/restore`, 'POST', { revision: archived.revision })).status, 200);
    assert.equal((await search('Rene Sample'))[0].branch, 'New Branch');
});

test('numbered HR imports omit unnumbered reference rows', async context => {
    const admin = adminRequest(await startApp(context));
    const csv = 'NO.,Last Name,First Name,DIVISION\n1,Sample,Lea,Training\n2,Sample,Rene,Operations\n,Reference,Only,Board';
    const result = await admin('/staff/preview', 'POST', { csv });
    assert.equal(result.status, 200);
    const preview = await result.json();
    assert.equal(preview.summary.add, 2);
    assert.deepEqual(preview.rows.map(row => row.staffName), ['Sample, Lea', 'Sample, Rene']);
    assert.equal((await admin('/staff/import', 'POST', { csv, revision: preview.revision })).status, 200);
    const { staff } = await (await admin('/staff')).json();
    assert.ok(staff.some(person => person.staffName === 'Sample, Lea'));
    assert.ok(!staff.some(person => person.staffName === 'Reference, Only'));

    const unnumbered = 'NO.,Last Name,First Name,DIVISION\n,Sample,Other,Training';
    const noNumbers = await (await admin('/staff/preview', 'POST', { csv: unnumbered })).json();
    assert.equal(noNumbers.summary.add, 1);
});

test('accepts one attendance per person per event, preserves history, and rejects stale selections', async context => {
    const request = await startApp(context);
    const admin = (path, options) => request(path, { ...options, token: fixtureAdmin });
    const submit = (eventId, staffKey) => request('/api/attend', {
        method: 'POST', token: fixtureAdmin, body: { eventId, staffKey, staffName: 'Client-supplied name', branch: 'Client-supplied branch' },
    });
    const search = async (eventId, query) => (await request('/api/staff/search', {
        method: 'POST', token: fixtureAdmin, body: { eventId, query },
    })).json();
    const { event: openEvent } = await (await request('/api/event', { token: fixtureAdmin })).json();
    assert.equal(openEvent.status, 'open');

    const employeeIdSubmission = await request('/api/attend', {
        method: 'POST', token: fixtureAdmin, body: { eventId: openEvent.id, employeeId: '000101' },
    });
    assert.equal(employeeIdSubmission.status, 400);
    const invalidSelection = await submit(openEvent.id, '000101');
    assert.equal(invalidSelection.status, 400);
    assert.equal((await invalidSelection.json()).code, 'INVALID_SELECTION');

    const { matches } = await search(openEvent.id, 'Alex Rivera');
    const main = matches.find(match => match.branch === 'Main Office');
    const north = matches.find(match => match.branch === 'North Branch');
    const lookupAgain = await search(openEvent.id, 'Alex Rivera');
    const reselected = lookupAgain.matches.find(match => match.branch === 'Main Office');
    const simultaneous = await Promise.all([
        submit(openEvent.id, main.staffKey),
        submit(openEvent.id, reselected.staffKey),
    ]);
    assert.deepEqual(simultaneous.map(response => response.status).sort(), [200, 201]);
    const receipts = await Promise.all(simultaneous.map(response => response.json()));
    assert.deepEqual(receipts.map(receipt => receipt.status).sort(), ['already_recorded', 'recorded']);
    assert.equal(receipts[0].timestamp, receipts[1].timestamp);
    assert.equal(receipts[0].staffName, 'Alex Rivera');
    assert.equal(receipts[0].branch, 'Main Office');
    assert.equal((await submit(openEvent.id, north.staffKey)).status, 201);

    const created = await admin('/api/admin/events', {
        method: 'POST',
        body: { name: 'Next Staff Event', location: 'Test room', startAt: '2026-12-04T01:00:00Z' },
    });
    assert.equal(created.status, 201);
    const { event: nextEvent } = await created.json();
    const nextEventPath = `/api/admin/events/${nextEvent.id}`;
    const openEventPath = `/api/admin/events/${openEvent.id}`;
    assert.equal((await admin(`${nextEventPath}/open`, { method: 'POST' })).status, 409);

    assert.equal((await admin(`${openEventPath}/close`, { method: 'POST' })).status, 200);
    assert.deepEqual(await (await request('/api/event', { token: fixtureAdmin })).json(), { event: null });
    assert.equal((await submit(openEvent.id, main.staffKey)).status, 409);
    assert.equal((await admin(`${nextEventPath}/open`, { method: 'POST' })).status, 200);

    const empty = await admin(`${nextEventPath}/attendance`);
    assert.deepEqual((await empty.json()).records, []);
    const stale = await submit(openEvent.id, main.staffKey);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'EVENT_CHANGED');
    const wrongEventKey = await submit(nextEvent.id, main.staffKey);
    assert.equal(wrongEventKey.status, 400);
    assert.equal((await wrongEventKey.json()).code, 'INVALID_SELECTION');
    const nextMatches = await search(nextEvent.id, 'Alex Rivera');
    const mainAtNext = nextMatches.matches.find(match => match.branch === 'Main Office');
    assert.equal((await submit(nextEvent.id, mainAtNext.staffKey)).status, 201);

    const history = await admin(`${openEventPath}/attendance`);
    assert.deepEqual((await history.json()).records.map(record => record.branch).sort(), ['Main Office', 'North Branch']);
    const exportResponse = await admin(`${openEventPath}/export`);
    assert.equal(exportResponse.status, 200);
    assert.match(exportResponse.headers.get('content-type'), /text\/csv/);
    const csv = await exportResponse.text();
    assert.match(csv, /Main Office.*Alex Rivera/);
    assert.doesNotMatch(csv, /staff_id|employee_id|000101|000104/i);
    const legacy = await admin('/api/admin/events/legacy/attendance');
    assert.equal((await legacy.json()).records[0].staffName, 'Sam Bautista');
});

test('previews HR CSV, refuses a stale preview, and applies identical imports once', async context => {
    const request = await startApp(context);
    const admin = (path, options) => request(`/api/admin/staff${path}`, { ...options, token: fixtureAdmin });
    const upload = (path, csv, revision) => admin(path, { method: 'POST', body: { csv, revision } });
    const csv = '\uFEFFID No.,First Name,Last Name,Branch\r\n000101,Alex,Rivera,Learning Center\r\n000195,Demo,Employee,Operations\r\n';

    const preview = await upload('/preview', csv);
    assert.equal(preview.status, 200);
    const { summary, revision } = await preview.json();
    assert.ok(revision);
    assert.equal(summary.add, 1);
    assert.equal(summary.update, 1);
    assert.equal(summary.invalid, 0);

    const before = await (await admin('')).json();
    assert.equal(before.staff.length, 4);
    assert.ok(before.staff.some(person => person.staffName === 'Alex Rivera' && person.branch === 'Main Office'));

    const duplicate = 'employeeId,staffName,branch\nTEST-1,First Demo,Ops\ntest-1,Second Demo,Ops\n';
    const invalidPreview = await upload('/preview', duplicate);
    assert.equal(invalidPreview.status, 200);
    const invalidReport = await invalidPreview.json();
    assert.ok(invalidReport.summary.invalid > 0);
    const invalidImport = await upload('/import', duplicate, invalidReport.revision);
    assert.ok(invalidImport.status >= 400 && invalidImport.status < 500);

    const interveningCsv = 'employeeId,staffName,branch\n000101,Alex Rivera,Lending\n';
    const intervening = await (await upload('/preview', interveningCsv)).json();
    assert.equal((await upload('/import', interveningCsv, intervening.revision)).status, 200);
    const staleImport = await upload('/import', csv, revision);
    assert.equal(staleImport.status, 409);
    assert.equal((await staleImport.json()).code, 'STAFF_CHANGED');

    const refreshed = await (await upload('/preview', csv)).json();
    const imported = await upload('/import', csv, refreshed.revision);
    assert.equal(imported.status, 200);
    const { summary: changes } = await imported.json();
    assert.equal(changes.add, 1);
    assert.equal(changes.update, 1);
    const after = await (await admin('')).json();
    assert.equal(after.staff.length, 5);
    assert.ok(after.staff.some(person => person.staffName === 'Employee, Demo' && person.branch === 'Operations'));

    const repeated = await upload('/import', csv, refreshed.revision);
    assert.equal(repeated.status, 200);
    const { summary: repeatedChanges } = await repeated.json();
    assert.equal(repeatedChanges.add, 0);
    assert.equal(repeatedChanges.update, 0);
    assert.equal(repeatedChanges.unchanged, 2);
});

test('imports a name and division HR roster with stable keys independent of row numbers', async context => {
    const request = await startApp(context);
    const upload = (path, csv, revision) => request(`/api/admin/staff/${path}`, {
        method: 'POST', token: fixtureAdmin, body: { csv, revision },
    });
    const { event } = await (await request('/api/event', { token: fixtureAdmin })).json();
    const search = () => request('/api/staff/search', {
        method: 'POST', token: fixtureAdmin, body: { eventId: event.id, query: 'Jordan Solis' },
    });
    const submit = staffKey => request('/api/attend', { method: 'POST', token: fixtureAdmin, body: { eventId: event.id, staffKey } });

    const firstCsv = '\uFEFF\r\n,,,\r\nNO.,Last Name,First Name,DIVISION\r\n1,Solis,Jordan,Finance\r\n2,Solis,Jordan,Operations\r\n';
    const initialPreview = await upload('preview', firstCsv);
    assert.equal(initialPreview.status, 200);
    const { summary, revision } = await initialPreview.json();
    assert.equal(summary.add, 2);
    assert.equal(summary.invalid, 0);
    assert.equal((await upload('import', firstCsv, revision)).status, 200);

    const initialLookup = await search();
    assert.equal(initialLookup.status, 200);
    const { matches } = await initialLookup.json();
    assert.deepEqual(matches.map(match => match.division).sort(), ['Finance', 'Operations']);
    const finance = matches.find(match => match.division === 'Finance');
    assert.equal((await submit(finance.staffKey)).status, 201);

    const reordered = 'NO.,Last Name,First Name,DIVISION\n7,Solis,Jordan,Operations\n16,Solis,Jordan,Finance\n';
    const previewAgain = await (await upload('preview', reordered)).json();
    assert.equal(previewAgain.summary.unchanged, 2);
    assert.equal((await upload('import', reordered, previewAgain.revision)).status, 200);

    const { matches: updated } = await (await search()).json();
    assert.equal(updated.length, 2);
    assert.equal((await submit(updated.find(match => match.division === 'Finance').staffKey)).status, 200);
    assert.equal((await submit(updated.find(match => match.division === 'Operations').staffKey)).status, 201);
});
