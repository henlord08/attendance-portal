const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../server');
const { createDemoStore } = require('../lib/demo-store');

const fixtureAdmin = 'fixture-admin-token';
const fixtureStaff = 'fixture-staff-token';

async function startApp(context, options = {}) {
    const store = createDemoStore({ now: () => new Date('2026-12-03T01:00:00Z') });
    const app = createApp({
        store,
        verifyToken: async token => {
            if (token === fixtureAdmin) return { uid: 'admin-1', name: 'Test Admin', email: 'admin@example.test', admin: true };
            if (token === fixtureStaff) return { uid: 'staff-1', name: 'Test Staff', admin: false };
            throw new Error('Invalid test token');
        },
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
        ['/api/admin/events/legacy/attendance', 'GET'],
        ['/api/admin/events/legacy/export', 'GET'],
        ['/api/admin/staff', 'GET'],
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
    const { event } = await (await request('/api/event')).json();
    const search = query => request('/api/staff/search', { method: 'POST', body: { eventId: event.id, query } });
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

test('accepts one attendance per person per event, preserves history, and rejects stale selections', async context => {
    const request = await startApp(context);
    const admin = (path, options) => request(path, { ...options, token: fixtureAdmin });
    const submit = (eventId, staffKey) => request('/api/attend', {
        method: 'POST', body: { eventId, staffKey, staffName: 'Client-supplied name', branch: 'Client-supplied branch' },
    });
    const search = async (eventId, query) => (await request('/api/staff/search', {
        method: 'POST', body: { eventId, query },
    })).json();
    const { event: openEvent } = await (await request('/api/event')).json();
    assert.equal(openEvent.status, 'open');

    const employeeIdSubmission = await request('/api/attend', {
        method: 'POST', body: { eventId: openEvent.id, employeeId: '000101' },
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
    assert.deepEqual(await (await request('/api/event')).json(), { event: null });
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
    const { event } = await (await request('/api/event')).json();
    const search = () => request('/api/staff/search', {
        method: 'POST', body: { eventId: event.id, query: 'Jordan Solis' },
    });
    const submit = staffKey => request('/api/attend', { method: 'POST', body: { eventId: event.id, staffKey } });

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
