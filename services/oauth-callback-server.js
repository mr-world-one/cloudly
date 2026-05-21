const http = require('http');

const { URL } = require('url');

const fs = require('fs');

const path = require('path');

function startOAuthCallbackServer({ port, onCallback }) {

    const server = http.createServer(async (req, res) => {

        try {

            const u = new URL(req.url, `http://localhost:${port}`);

            // Serve logo (embedded as data URI would also work, but this keeps it simple).

            if (u.pathname === '/assets/cloudly_logo.png') {

                const p = path.join(__dirname, '..', 'assets', 'cloudly_logo.png');

                if (!fs.existsSync(p)) {

                    res.writeHead(404);

                    res.end('Not found');

                    return;

                }

                const buf = fs.readFileSync(p);

                res.writeHead(200, {

                    'Content-Type': 'image/png',

                    'Cache-Control': 'no-store, max-age=0'

                });

                res.end(buf);

                return;

            }

            const m = u.pathname.match(/^\/oauth\/(google|microsoft)\/callback$/);

            if (!m) {

                res.writeHead(404);

                res.end('Not found');

                return;

            }

            // default provider id
            const providerId = m[1] === 'microsoft' ? 'onedrive' : 'google';

            const params = Object.fromEntries(u.searchParams.entries());
            const diskId = (u.searchParams.get('disk') || '').toString().trim();

            try {
                await onCallback({ providerId, diskId, url: u.toString(), params });

                res.writeHead(200, {

                    'Content-Type': 'text/html; charset=utf-8',

                    'Cache-Control': 'no-store, max-age=0'

                });

                // ASCII-only text to avoid mojibake if the source file encoding is not UTF-8.

                res.end(`<!doctype html>

<html lang="en">

<head>

  <meta charset="utf-8" />

  <meta http-equiv="Content-Type" content="text/html; charset=utf-8" />

  <meta name="viewport" content="width=device-width, initial-scale=1" />

  <title>OAuth complete</title>

  <style>

    :root { color-scheme: light; }

    body {

      margin: 0;

      min-height: 100vh;

      display: grid;

      place-items: center;

      font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif;

      background: radial-gradient(1200px 600px at 50% 0%, #e0f2fe, #ffffff 55%, #f8fafc);

      color: #0f172a;

    }

    .card {

      width: min(560px, 92vw);

      background: rgba(255,255,255,0.85);

      border: 1px solid #e2e8f0;

      border-radius: 16px;

      box-shadow: 0 18px 60px rgba(2, 6, 23, 0.12);

      padding: 20px 18px;

      text-align: center;

      backdrop-filter: blur(10px);

    }

    .logo {

      width: 240px;

      height: 160px;

      object-fit: cover;

      object-position: center 35%;

      border-radius: 18px;

      box-shadow: 0 12px 30px rgba(2, 6, 23, 0.14);

      animation: float 2.4s ease-in-out infinite;

    }

    @keyframes float {

      0%, 100% { transform: translateY(0); }

      50% { transform: translateY(-8px); }

    }

    h1 {

      margin: 12px 0 6px;

      font-size: 20px;

      font-weight: 800;

      letter-spacing: 0.2px;

    }

    p {

      margin: 0;

      color: #334155;

      line-height: 1.45;

    }

    .muted { margin-top: 10px; font-size: 12px; color: #64748b; }

  </style>

</head>

<body>

  <div class="card" role="status" aria-live="polite">

    <img class="logo" src="/assets/cloudly_logo.png" alt="Cloudly" />

    <h1>Drive connected</h1>

    <p>Authorization complete. Return to the app; it will refresh automatically.</p>

    <div class="muted">You can close this tab.</div>

  </div>

</body>

</html>`);
            } catch (e) {
                console.error('[oauth-callback] completeAuth failed', e);
                res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h2>OAuth error</h2><pre>${String(e && (e.stack || e.message) || e)}</pre>`);
            }

            return;

        } catch (e) {

            res.writeHead(500);

            res.end('Error');

        }

    });

    return new Promise((resolve, reject) => {

        server.listen(port, '127.0.0.1', () => resolve(server));

        server.on('error', reject);

    });

}

module.exports = { startOAuthCallbackServer };

