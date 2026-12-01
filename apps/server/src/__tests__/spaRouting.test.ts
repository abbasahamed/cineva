import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { app, server } from '../index.js';
import { CONFIG } from '../config.js';

describe('SPA routing', () => {
  const originalWebDistPath = CONFIG.WEB_DIST_PATH;
  let webDistPath: string;
  let serverUrl: string;
  let startedServer = false;

  beforeAll(async () => {
    webDistPath = fs.mkdtempSync(path.join(os.tmpdir(), 'cineva-spa-routing-'));
    fs.writeFileSync(path.join(webDistPath, 'index.html'), '<!doctype html><html><body>CINEVA SPA</body></html>');
    CONFIG.WEB_DIST_PATH = webDistPath;

    if (!server.listening) {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      startedServer = true;
    }
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
    serverUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    CONFIG.WEB_DIST_PATH = originalWebDistPath;
    if (startedServer && server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    fs.rmSync(webDistPath, { recursive: true, force: true });
  });

  it('serves index.html for direct room loads and refreshes', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request(app).get('/room/GJSWJX').set('Accept', 'text/html');
      expect(response.status).toBe(200);
      expect(response.type).toBe('text/html');
      expect(response.text).toContain('CINEVA SPA');
    }
  });

  it('keeps API responses JSON and returns a JSON 404 for unknown API routes', async () => {
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });

    const missing = await request(app).get('/api/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.type).toBe('application/json');
    expect(missing.body).toEqual({ error: 'API endpoint not found' });
  });

  it('does not send SPA HTML for non-navigation requests', async () => {
    const response = await request(app).get('/room/GJSWJX').set('Accept', 'application/json');
    expect(response.status).toBe(404);
    expect(response.text).not.toContain('CINEVA SPA');
  });

  it('keeps the Socket.IO handshake available', async () => {
    const response = await request(serverUrl).get('/socket.io/?EIO=4&transport=polling');
    expect(response.status).toBe(200);
    expect(response.text).toMatch(/^0\{/);
  });
});
