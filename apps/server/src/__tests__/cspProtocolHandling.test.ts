import { describe, it, expect } from 'vitest';
import express from 'express';
import helmet from 'helmet';
import http from 'http';

describe('Content Security Policy & Protocol Handling', () => {
  function createTestApp() {
    const app = express();
    app.use((req, res, next) => {
      const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
            imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
            mediaSrc: ["'self'", 'blob:', 'data:', 'https:'],
            connectSrc: ["'self'", 'ws:', 'wss:', 'http:', 'https:'],
            frameSrc: ["'none'"],
            objectSrc: ["'none'"],
            upgradeInsecureRequests: isHttps ? [] : null,
          },
        },
      })(req, res, next);
    });
    app.get('/test', (_req, res) => res.send('OK'));
    return app;
  }

  it('omits upgrade-insecure-requests on plain HTTP LAN connections', async () => {
    const app = createTestApp();
    const server = app.listen(0);
    const port = (server.address() as any).port;

    const csp = await new Promise<string | undefined>((resolve, reject) => {
      const req = http.get(`http://localhost:${port}/test`, (res) => {
        resolve(res.headers['content-security-policy'] as string);
      });
      req.on('error', reject);
    });

    server.close();
    expect(csp).toBeDefined();
    expect(csp).not.toContain('upgrade-insecure-requests');
  });

  it('includes upgrade-insecure-requests on HTTPS connections (e.g. via x-forwarded-proto: https)', async () => {
    const app = createTestApp();
    const server = app.listen(0);
    const port = (server.address() as any).port;

    const csp = await new Promise<string | undefined>((resolve, reject) => {
      const req = http.get(
        {
          hostname: 'localhost',
          port,
          path: '/test',
          headers: {
            'x-forwarded-proto': 'https',
          },
        },
        (res) => {
          resolve(res.headers['content-security-policy'] as string);
        }
      );
      req.on('error', reject);
    });

    server.close();
    expect(csp).toBeDefined();
    expect(csp).toContain('upgrade-insecure-requests');
  });
});

