const http = require('http');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');

// Text inside the HTML of a page.
function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// What the page says, in the language of the app (CL-119). The file is UTF-8 (CL-031) and the
// page is sent as UTF-8, so Ukrainian text needs no escaping.
const TEXT = {
    en: {
        connectedTitle: 'Drive connected',
        connectedText: 'The sign-in is complete. Go back to Cloudly: the drive is connected there.',
        failedTitle: 'Drive not connected',
        failedText: 'Cloudly could not finish the sign-in. Go back to Cloudly and start it again.',
        closeTab: 'You can close this tab.'
    },
    uk: {
        connectedTitle: 'Диск підключено',
        connectedText: 'Вхід завершено. Поверніться до Cloudly: диск там уже підключено.',
        failedTitle: 'Диск не підключено',
        failedText: 'Cloudly не вдалося завершити вхід. Поверніться до Cloudly й почніть його знову.',
        closeTab: 'Цю вкладку можна закрити.'
    }
};

// The Ukrainian sentence of each OAUTH_* error; in English the error says its own.
const UK_FAILURE = {
    OAUTH_UNEXPECTED: 'Cloudly не починав входу для цього диска, тому цю відповідь пропущено. Почніть вхід у Cloudly.',
    OAUTH_STATE_INVALID: 'Ця відповідь не належить до входу, який почав Cloudly (старе або підроблене посилання), тому її пропущено. Завершіть вхід у найновішій вкладці браузера або почніть його знову в Cloudly.',
    OAUTH_STATE_EXPIRED: 'Вхід тривав надто довго, і його строк минув. Почніть його знову в Cloudly.',
    OAUTH_DENIED: 'Вхід скасовано або доступу не надано. Якщо хочете підключити диск, почніть вхід знову в Cloudly.',
    OAUTH_NO_CODE: 'У відповіді немає коду авторизації. Почніть вхід знову в Cloudly.',
    OAUTH_NO_DISK: 'Цього диска в Cloudly вже немає (мабуть, його вилучили), тому нічого не підключено. Додайте диск у Cloudly й підключіть його.',
    OAUTH_SUPERSEDED: 'Поки вхід завершувався, диск відключили, вилучили або в нього увійшли знову, тому нічого не збережено.'
};

function textOf(lang) {
    return TEXT[lang] || TEXT.en;
}

// The page the browser tab shows when a sign-in ends.
function resultPage(heading, text, lang) {
    return `<!doctype html>
<html lang="${lang === 'uk' ? 'uk' : 'en'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(heading)}</title>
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
    h1 { margin: 12px 0 6px; font-size: 20px; font-weight: 800; letter-spacing: 0.2px; }
    p { margin: 0; color: #334155; line-height: 1.45; }
    .muted { margin-top: 10px; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <div class="card" role="status" aria-live="polite">
    <img class="logo" src="/assets/cloudly_logo.png" alt="Cloudly" />
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(text)}</p>
    <div class="muted">${escapeHtml(textOf(lang).closeTab)}</div>
  </div>
</body>
</html>`;
}

// What a failed sign-in tells the user (CL-017): the sentence of an OAUTH_* error (cancelled,
// expired, an old tab, CL-010), anything else in general words. Codes, provider answers and
// stacks go only to the log. The code is read from the front of the message when the error has
// none of its own, as the errors main throws (CL-119).
function failureText(e, lang) {
    const message = e && typeof e.message === 'string' ? e.message : '';
    const lead = /^(OAUTH_[A-Z_]+): /.exec(message);
    const code = (e && typeof e.code === 'string' && e.code.startsWith('OAUTH_')) ? e.code : (lead ? lead[1] : null);
    if (code && message.startsWith(`${code}: `)) {
        if (lang === 'uk') return UK_FAILURE[code] || TEXT.uk.failedText;
        const text = message.slice(code.length + 2);
        return text.charAt(0).toUpperCase() + text.slice(1);
    }
    return textOf(lang).failedText;
}

// getLang tells the language of the app when a page is made: 'en' or 'uk'.
function startOAuthCallbackServer({ port, onCallback, getLang }) {
    const langNow = () => {
        try { return typeof getLang === 'function' && getLang() === 'uk' ? 'uk' : 'en'; } catch { return 'en'; }
    };
    const server = http.createServer(async (req, res) => {
        try {
            const u = new URL(req.url, `http://localhost:${port}`);

            if (u.pathname === '/assets/cloudly_logo.png') {
                const p = path.join(__dirname, '..', 'assets', 'cloudly_logo.png');
                if (!fs.existsSync(p)) {
                    res.writeHead(404);
                    res.end('Not found');
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
                res.end(fs.readFileSync(p));
                return;
            }

            const m = u.pathname.match(/^\/oauth\/(google|microsoft)\/callback$/);
            if (!m) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }

            const providerId = m[1] === 'microsoft' ? 'onedrive' : 'google';
            const params = Object.fromEntries(u.searchParams.entries());
            const diskId = (u.searchParams.get('disk') || '').toString().trim();
            const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0' };
            try {
                await onCallback({ providerId, diskId, url: u.toString(), params });
                const lang = langNow();
                res.writeHead(200, headers);
                res.end(resultPage(textOf(lang).connectedTitle, textOf(lang).connectedText, lang));
            } catch (e) {
                console.error('[oauth-callback] completeAuth failed', e);
                const lang = langNow();
                res.writeHead(500, headers);
                res.end(resultPage(textOf(lang).failedTitle, failureText(e, lang), lang));
            }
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

module.exports = { startOAuthCallbackServer, failureText };
