const path = require('node:path');
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const express = require('express');
const { AppError } = require('./lib/errors');
const { EMPLOYEE_ID, canonicalId, parseStaffCsv, reviewStaffRows, attendanceCsv } = require('./lib/roster-csv');
const { staffForAdmin } = require('./lib/admin-records');

const PUBLIC_DIRECTORY = path.join(__dirname, 'public');
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const LEGACY_EVENT = {
    id: 'legacy', name: 'Legacy attendance', location: '', startAt: null, status: 'archived',
    createdAt: null, openedAt: null, closedAt: null
};

function textInput(value, maxLength) {
    return typeof value === 'string' && value.length <= maxLength && !/[\r\n\0]/.test(value)
        ? value.trim()
        : null;
}

function validEventDate(value) {
    if (value === null) return true;
    if (typeof value !== 'string') return false;
    const pattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
    const [, date] = pattern.exec(value) || [];
    if (!date || date.startsWith('0000') || !Number.isFinite(Date.parse(value))) return false;
    return new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
}

function parseEvent(input) {
    const name = textInput(input?.name, 120);
    const location = textInput(input?.location ?? '', 160);
    const startAt = input?.startAt === '' ? null : (input?.startAt ?? null);
    if (!name || location === null || !validEventDate(startAt)) {
        throw new AppError(400, 'INVALID_INPUT', 'Enter an event name and check the location and date.');
    }
    return { name, location, startAt };
}

function recordText(input, names) {
    const fields = { staffName: textInput(input?.staffName, 150) };
    for (const name of names) fields[name] = textInput(input?.[name] ?? '', 100);
    if (!fields.staffName || Object.values(fields).includes(null)) {
        throw new AppError(400, 'INVALID_INPUT', 'Enter a staff name and check the organizational details.');
    }
    return fields;
}

function parseAttendance(input, adding) {
    const details = recordText(input, ['branch', 'division']);
    const employeeId = input?.employeeId ?? '';
    if ((adding || employeeId !== '') && (typeof employeeId !== 'string' || !EMPLOYEE_ID.test(employeeId))) {
        throw new AppError(400, 'INVALID_INPUT', 'Choose a staff member from the roster.');
    }
    if (typeof input?.timestamp !== 'string' || !validEventDate(input.timestamp)) {
        throw new AppError(400, 'INVALID_INPUT', 'Enter a valid check-in date and time.');
    }
    return { ...details, employeeId: canonicalId(employeeId), timestamp: new Date(input.timestamp).toISOString() };
}

function readRevision(input) {
    if (typeof input?.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision)) {
        throw new AppError(409, 'RECORD_CHANGED', 'Refresh the list before making this change.');
    }
    return input.revision;
}

function staffSelection(secret) {
    const key = secret ? createHash('sha256').update(secret).digest() : randomBytes(32);
    const eventData = (eventId, uid) => Buffer.from(JSON.stringify([eventId, uid]));

    function create(eventId, uid, employeeId) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(eventData(eventId, uid));
        const encrypted = Buffer.concat([cipher.update(employeeId, 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
    }

    function read(eventId, uid, staffKey) {
        try {
            if (typeof staffKey !== 'string' || !/^[A-Za-z0-9_-]{39,160}$/.test(staffKey)) throw new Error();
            const value = Buffer.from(staffKey, 'base64url');
            const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
            decipher.setAAD(eventData(eventId, uid));
            decipher.setAuthTag(value.subarray(12, 28));
            const employeeId = Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
            if (!EMPLOYEE_ID.test(employeeId)) throw new Error();
            return employeeId;
        } catch {
            throw new AppError(400, 'INVALID_SELECTION', 'Select the attendee from the current search results and try again.');
        }
    }

    return { create, read };
}

function validPublicEventId(eventId) {
    return typeof eventId === 'string' && EVENT_ID.test(eventId) && eventId !== 'legacy';
}

function createApp({ store, verifyToken, findOrCreateOperator, firebaseConfig = null, demo = false, selectionSecret }) {
    const app = express();
    const selections = staffSelection(selectionSecret);
    app.disable('x-powered-by');

    app.use('/api', (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        next();
    });
    app.use('/api', express.json({ limit: '220kb' }));

    async function authenticate(req, res, next) {
        const token = /^Bearer (\S+)$/i.exec(req.get('Authorization') || '')?.[1];
        if (!token) throw new AppError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
        if (demo && token === 'attendance-demo-admin') {
            req.identity = { uid: 'local-demo', admin: true, name: 'Demo administrator', email: 'demo@example.invalid' };
        } else {
            try {
                req.identity = await verifyToken(token);
            } catch {
                throw new AppError(401, 'AUTH_REQUIRED', 'Your session is invalid or has expired. Sign in again.');
            }
        }
        if (!req.identity?.uid) throw new AppError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
        next();
    }

    app.get('/api/config', (req, res) => res.json({ firebase: firebaseConfig, demo }));
    app.get('/api/event', authenticate, async (req, res) => {
        const event = await store.getActiveEvent();
        if (event) await store.authorizeOperator(event.id, req.identity);
        res.json({ event });
    });
    app.post('/api/staff/search', authenticate, async (req, res) => {
        const { eventId, query } = req.body || {};
        const name = textInput(query, 100);
        if (!validPublicEventId(eventId) || !name || name.length < 2) {
            throw new AppError(400, 'INVALID_INPUT', 'Enter at least two letters of the attendee’s name.');
        }
        const staff = await store.searchStaff(eventId, name, req.identity);
        const matches = staff.slice(0, 8).map((record) => ({
            staffKey: selections.create(eventId, req.identity.uid, record.sourceEmployeeId || record.employeeId),
            staffName: record.staffName,
            division: record.division || '',
            branch: record.branch || '',
            position: record.position || ''
        }));
        res.json({ matches });
    });
    app.post('/api/attend', authenticate, async (req, res) => {
        const { eventId, staffKey } = req.body || {};
        if (!validPublicEventId(eventId)) {
            throw new AppError(400, 'INVALID_INPUT', 'Open the current event and select an attendee.');
        }
        const employeeId = selections.read(eventId, req.identity.uid, staffKey);
        const record = await store.checkIn(eventId, employeeId, req.identity);
        const { status, timestamp, staffName, division = '', branch = '', position = '', eventName } = record;
        res.status(status === 'recorded' ? 201 : 200).json({
            status, timestamp, staffName, division, branch, position, eventName
        });
    });

    const adminRoutes = express.Router();
    app.use('/api/admin', adminRoutes);
    adminRoutes.use(authenticate, (req, res, next) => {
        if (req.identity.admin !== true) {
            throw new AppError(403, 'ADMIN_REQUIRED', 'This account does not have attendance administrator access.');
        }
        req.admin = req.identity;
        next();
    });

    adminRoutes.param('id', (req, res, next, value) => {
        if (!EVENT_ID.test(value)) throw new AppError(404, 'EVENT_NOT_FOUND', 'This event could not be found.');
        next();
    });
    adminRoutes.param('recordId', (req, res, next, value) => {
        if (!EVENT_ID.test(value)) throw new AppError(404, 'ATTENDANCE_NOT_FOUND', 'This check-in could not be found.');
        next();
    });
    adminRoutes.param('staffId', (req, res, next, value) => {
        if (!EMPLOYEE_ID.test(value)) throw new AppError(404, 'STAFF_NOT_FOUND', 'This staff record could not be found.');
        req.params.staffId = canonicalId(value);
        next();
    });

    adminRoutes.get('/session', (req, res) => {
        res.json({ name: req.admin.name || req.admin.email || 'Administrator', email: req.admin.email || '' });
    });
    adminRoutes.get('/events', async (req, res) => {
        const { events, activeEventId } = await store.listEvents();
        res.json({ events: [...events, LEGACY_EVENT], activeEventId });
    });
    adminRoutes.post('/events', async (req, res) => {
        const event = await store.createEvent(parseEvent(req.body), req.admin.uid);
        res.status(201).json({ event });
    });
    adminRoutes.get('/events/:id/operators', async (req, res) => {
        res.json(await store.listOperators(req.params.id));
    });
    adminRoutes.post('/events/:id/operators', async (req, res) => {
        const email = textInput(req.body?.email, 254)?.toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            throw new AppError(400, 'INVALID_INPUT', 'Enter the operator’s email address.');
        }
        const { editable } = await store.listOperators(req.params.id);
        if (!editable) throw new AppError(409, 'EVENT_STATE', 'Archived operator assignments are read-only.');
        const user = demo ? { uid: createHash('sha256').update(email).digest('hex'), email } : await findOrCreateOperator(email);
        if (user.disabled) throw new AppError(409, 'OPERATOR_DISABLED', 'This Firebase account is disabled.');
        if (user.customClaims?.admin === true) {
            throw new AppError(409, 'OPERATOR_ALREADY_ADMIN', 'This administrator already has check-in access.');
        }
        const operator = await store.changeOperator(req.params.id, { uid: user.uid, email: user.email }, 'assign', req.admin.uid);
        res.status(201).json({ operator });
    });
    adminRoutes.delete('/events/:id/operators/:operatorId', async (req, res) => {
        const uid = req.params.operatorId;
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new AppError(400, 'INVALID_INPUT', 'Select an assigned operator.');
        await store.changeOperator(req.params.id, { uid }, 'revoke', req.admin.uid);
        res.status(204).end();
    });
    for (const action of ['open', 'close']) {
        adminRoutes.post('/events/:id/' + action, async (req, res) => {
            if (req.params.id === LEGACY_EVENT.id) {
                throw new AppError(409, 'EVENT_STATE', 'Legacy attendance is a read-only archive.');
            }
            const event = await store.changeEvent(req.params.id, action, req.admin.uid);
            res.json({ event });
        });
    }
    adminRoutes.get('/events/:id/attendance', async (req, res) => {
        const records = await store.listAttendance(req.params.id);
        res.json({ records });
    });
    adminRoutes.post('/events/:id/attendance', async (req, res) => {
        if (req.params.id === LEGACY_EVENT.id) {
            throw new AppError(409, 'EVENT_STATE', 'Choose an event to add a check-in.');
        }
        const record = await store.changeAttendance(req.params.id, null, 'add',
            parseAttendance(req.body, true), null, req.admin.uid);
        res.status(201).json({ record });
    });
    adminRoutes.patch('/events/:id/attendance/:recordId', async (req, res) => {
        const record = await store.changeAttendance(req.params.id, req.params.recordId, 'edit',
            parseAttendance(req.body, false), readRevision(req.body), req.admin.uid);
        res.json({ record });
    });
    adminRoutes.delete('/events/:id/attendance/:recordId', async (req, res) => {
        await store.changeAttendance(req.params.id, req.params.recordId, 'delete', null, readRevision(req.body), req.admin.uid);
        res.status(204).end();
    });
    adminRoutes.get('/events/:id/export', async (req, res) => {
        const records = await store.listAttendance(req.params.id);
        res.attachment('attendance-' + req.params.id + '.csv');
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.send(attendanceCsv(records));
    });
    adminRoutes.get('/staff', async (req, res) => {
        const staff = (await store.listStaff()).map(staffForAdmin);
        res.json({ staff });
    });
    adminRoutes.post('/staff', async (req, res) => {
        const staff = await store.changeStaff(null, 'add', recordText(req.body, ['branch', 'division', 'position']), null, req.admin.uid);
        res.status(201).json({ staff });
    });
    adminRoutes.patch('/staff/:staffId', async (req, res) => {
        const staff = await store.changeStaff(req.params.staffId, 'edit',
            recordText(req.body, ['branch', 'division', 'position']), readRevision(req.body), req.admin.uid);
        res.json({ staff });
    });
    adminRoutes.delete('/staff/:staffId', async (req, res) => {
        await store.changeStaff(req.params.staffId, 'remove', null, readRevision(req.body), req.admin.uid);
        res.status(204).end();
    });
    adminRoutes.post('/staff/:staffId/restore', async (req, res) => {
        const staff = await store.changeStaff(req.params.staffId, 'restore', null, readRevision(req.body), req.admin.uid);
        res.json({ staff });
    });
    adminRoutes.post('/staff/preview', async (req, res) => {
        const rows = await parseStaffCsv(req.body?.csv);
        res.json(reviewStaffRows(rows, await store.listStaff()));
    });
    adminRoutes.post('/staff/import', async (req, res) => {
        const parsed = await parseStaffCsv(req.body?.csv);
        const { summary } = reviewStaffRows(parsed, []);
        if (summary.invalid) {
            throw new AppError(422, 'INVALID_CSV', 'Correct all invalid records before importing the file.');
        }
        const revision = req.body?.revision;
        if (!/^[a-f0-9]{64}$/.test(typeof revision === 'string' ? revision : '')) {
            throw new AppError(409, 'STAFF_CHANGED', 'Preview the CSV file before importing.');
        }
        const result = await store.importStaff(parsed, req.admin.uid, revision);
        res.json({ summary: result });
    });

    app.use('/api', (req, res) => res.status(404).json({ code: 'NOT_FOUND', message: 'This endpoint could not be found.' }));
    app.get('/', (req, res) => res.sendFile('index.html', { root: PUBLIC_DIRECTORY }));
    app.get('/admin', (req, res) => res.sendFile('admin.html', { root: PUBLIC_DIRECTORY }));
    app.use(express.static(PUBLIC_DIRECTORY, { index: false, dotfiles: 'deny', redirect: false }));
    app.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        if (error instanceof AppError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        if (error.type === 'entity.too.large') {
            return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'The submission is too large.' });
        }
        if (error.type === 'entity.parse.failed') {
            return res.status(400).json({ code: 'INVALID_INPUT', message: 'The submission could not be read.' });
        }
        // Keep staff data and credentials out of application logs.
        console.error('Attendance request failed:', req.method, req.route?.path || 'unknown', String(error.code || error.name));
        return res.status(500).json({ code: 'SERVER_ERROR', message: 'The service could not complete this request. Please try again.' });
    });

    return app;
}

function productionApp() {
    const { getAuth } = require('firebase-admin/auth');
    const { getFirestore } = require('firebase-admin/firestore');
    const { initializeFirebase, getFirebaseWebConfig } = require('./lib/firebase');
    const { createFirestoreStore } = require('./lib/firestore-store');

    const firebase = initializeFirebase();
    const auth = getAuth(firebase);
    return createApp({
        store: createFirestoreStore(getFirestore(firebase)),
        verifyToken: (token) => auth.verifyIdToken(token, true),
        findOrCreateOperator: async (email) => {
            try {
                return await auth.getUserByEmail(email);
            } catch (error) {
                if (error.code !== 'auth/user-not-found') throw error;
            }
            try {
                return await auth.createUser({ email, password: randomBytes(32).toString('base64url') + 'aA1!' });
            } catch (error) {
                if (error.code === 'auth/email-already-exists') return auth.getUserByEmail(email);
                if (error.code === 'auth/invalid-email') throw new AppError(400, 'INVALID_INPUT', 'Enter a valid email address.');
                throw error;
            }
        },
        firebaseConfig: getFirebaseWebConfig(firebase),
        selectionSecret: process.env.ATTENDANCE_SELECTION_SECRET
    });
}

if (require.main === module) {
    const port = Number(process.env.PORT || 3000);
    const demo = process.env.ATTENDANCE_DEMO === '1';
    if (demo) {
        const { createDemoStore } = require('./lib/demo-store');
        createApp({ store: createDemoStore(), demo: true }).listen(port, '127.0.0.1', () => {
            console.log('Attendance demo available at http://127.0.0.1:' + port);
        });
    } else {
        productionApp().listen(port, () => console.log('Attendance server listening on port ' + port));
    }
}

module.exports = { createApp };
