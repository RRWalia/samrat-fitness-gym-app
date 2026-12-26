// Minimal zero-dependency Cloudflare R2 client using AWS Signature V4.
// Uses Node 22 built-in crypto and fetch so no extra npm dependencies are required.
// Supports uploading/downloading SQLite backups and static assets (e.g. trainer/add-on images, receipts).

const crypto = require('crypto');

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeS3Path(key) {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function getR2Config(env = process.env) {
  const accountId = env.R2_ACCOUNT_ID;
  const bucket = env.R2_BUCKET_NAME;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const backupPrefix = (env.R2_BACKUP_PREFIX || 'backups/sqlite').replace(/^\/+|\/+$/g, '');
  const publicBaseUrl = (env.R2_PUBLIC_BASE_URL || '').replace(/\/+$/, '');

  const missing = [];
  if (!accountId) missing.push('R2_ACCOUNT_ID');
  if (!bucket) missing.push('R2_BUCKET_NAME');
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');

  return {
    configured: missing.length === 0,
    missing,
    accountId,
    bucket,
    accessKeyId,
    secretAccessKey,
    backupPrefix,
    publicBaseUrl,
    endpointHost: accountId ? `${accountId}.r2.cloudflarestorage.com` : ''
  };
}

function assertR2Configured(config) {
  if (!config.configured) {
    throw new Error(`Cloudflare R2 is not configured. Missing env var(s): ${config.missing.join(', ')}`);
  }
}

function signRequest({ method, host, canonicalUri, headers, payloadHash, accessKeyId, secretAccessKey, date = new Date() }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';

  const normalizedHeaders = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  };
  for (const [k, v] of Object.entries(headers || {})) {
    normalizedHeaders[k.toLowerCase()] = String(v).trim();
  }

  const sortedKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    '', // query string
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    ...normalizedHeaders,
    authorization
  };
}

async function putObject(key, body, contentType = 'application/octet-stream', config = getR2Config()) {
  assertR2Configured(config);
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const cleanKey = key.replace(/^\/+/, '');
  const canonicalUri = `/${encodeURIComponent(config.bucket)}/${encodeS3Path(cleanKey)}`;
  const payloadHash = sha256Hex(buffer);

  const signedHeaders = signRequest({
    method: 'PUT',
    host: config.endpointHost,
    canonicalUri,
    headers: { 'content-type': contentType },
    payloadHash,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey
  });

  const url = `https://${config.endpointHost}${canonicalUri}`;
  const response = await fetch(url, {
    method: 'PUT',
    headers: signedHeaders,
    body: buffer
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`R2 PUT failed (${response.status} ${response.statusText}) for ${cleanKey}: ${text.slice(0, 300)}`);
  }

  return {
    key: cleanKey,
    bytes: buffer.length,
    etag: response.headers.get('etag'),
    sha256: payloadHash,
    publicUrl: config.publicBaseUrl ? `${config.publicBaseUrl}/${encodeS3Path(cleanKey)}` : null
  };
}

async function getObject(key, config = getR2Config()) {
  assertR2Configured(config);
  const cleanKey = key.replace(/^\/+/, '');
  const canonicalUri = `/${encodeURIComponent(config.bucket)}/${encodeS3Path(cleanKey)}`;
  const payloadHash = sha256Hex('');

  const signedHeaders = signRequest({
    method: 'GET',
    host: config.endpointHost,
    canonicalUri,
    headers: {},
    payloadHash,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey
  });

  const url = `https://${config.endpointHost}${canonicalUri}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: signedHeaders
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`R2 GET failed (${response.status} ${response.statusText}) for ${cleanKey}: ${text.slice(0, 300)}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

module.exports = {
  getR2Config,
  assertR2Configured,
  signRequest,
  putObject,
  getObject
};
