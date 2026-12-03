const path = require('node:path');
const fs = require('node:fs');
const { applicationDefault, cert, initializeApp } = require('firebase-admin/app');

function initializeFirebase() {
    const configuredPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    const secretFile = configuredPath || [
        '/etc/secrets/service-account-key.json',
        path.join(__dirname, '..', 'service-account-key.json')
    ].find((filename) => fs.existsSync(filename));

    const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
        : secretFile && JSON.parse(fs.readFileSync(secretFile, 'utf8'));
    const projectId = process.env.FIREBASE_PROJECT_ID || serviceAccount?.project_id || serviceAccount?.projectId;
    return initializeApp({
        credential: serviceAccount ? cert(serviceAccount) : applicationDefault(),
        projectId
    });
}

function getFirebaseWebConfig(firebase) {
    const web = process.env.FIREBASE_WEB_CONFIG ? JSON.parse(process.env.FIREBASE_WEB_CONFIG) : {};
    const projectId = firebase.options.projectId || process.env.GCLOUD_PROJECT;
    const apiKey = web.apiKey || process.env.FIREBASE_WEB_API_KEY;
    const authDomain = web.authDomain || process.env.FIREBASE_AUTH_DOMAIN;
    const webProjectId = web.projectId || projectId;
    if (projectId && webProjectId && projectId !== webProjectId) {
        throw new Error('Firebase web and server configuration must use the same project ID.');
    }
    return apiKey && authDomain && webProjectId ? { apiKey, authDomain, projectId: webProjectId } : null;
}

module.exports = { initializeFirebase, getFirebaseWebConfig };
