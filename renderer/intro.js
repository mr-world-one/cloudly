// CL-114: the start-up intro, variant A ("pen") of the mock-ups chosen on 2026-12-30. A pen traces
// the cloud outline of the header logo and writes its letters one by one; then the logo flies to
// its place in the header while the window shows through, and the header logo takes over.
// It plays once per page load, and the page loads once per start: closing the window only hides
// it in the tray. A click or a key skips it; with animation effects off in the system
// (prefers-reduced-motion) there is none, and a window hidden or minimised ends it. Nothing waits
// for it: app.js loads the drives underneath.
'use strict';

(() => {
    const overlay = document.getElementById('intro');
    if (!overlay) return;
    try {
        play(overlay);
    } catch (e) {
        // whatever broke, the window must not stay behind a white sheet
        console.error('[intro]', e);
        overlay.remove();
    }

    function play(overlay) {
        const brand = document.querySelector('.brand-logo');
        const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced || !brand || !brand.viewBox || !brand.viewBox.baseVal) {
            overlay.remove();
            return;
        }

        const NS = 'http://www.w3.org/2000/svg';
        // The timeline, ms from the first frame.
        const DURATION = 3500;
        const OUTLINE = [0, 1100];          // the pen traces the cloud
        const PEN_GONE = 1250;              // and fades away
        const LETTER_FIRST = 1100;          // the first letter starts here,
        const LETTER_STEP = 170;            // each next one this much later,
        const LETTER_TIME = 420;            // and each takes this long to write
        const FLIGHT = [2800, 3500];        // the logo flies to the header
        const REVEAL = [2900, 3350];        // while the white sheet fades and the window shows

        const seg = (t, [a, b]) => (t <= a ? 0 : t >= b ? 1 : (t - a) / (b - a));
        const lerp = (a, b, p) => a + (b - a) * p;
        const inOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - ((-2 * x + 2) ** 3) / 2);
        const out3 = (x) => 1 - (1 - x) ** 3;
        const sine = (x) => (1 - Math.cos(Math.PI * x)) / 2;

        // A copy of the header logo in window pixels, its gradients under ids of its own. The logo's
        // coordinates are those of the header SVG's viewBox; (CX, CY) is its middle.
        const vb = brand.viewBox.baseVal;
        const CX = vb.x + vb.width / 2;
        const CY = vb.y + vb.height / 2;
        const svg = document.createElementNS(NS, 'svg');
        const logo = document.createElementNS(NS, 'g');
        for (const node of brand.childNodes) logo.appendChild(node.cloneNode(true));
        for (const node of logo.querySelectorAll('[id]')) node.id = `intro-${node.id}`;
        for (const node of logo.querySelectorAll('[stroke^="url(#"]')) {
            node.setAttribute('stroke', node.getAttribute('stroke').replace('url(#', 'url(#intro-'));
        }
        const circle = (attrs) => {
            const c = document.createElementNS(NS, 'circle');
            for (const [k, v] of Object.entries(attrs)) c.setAttribute(k, v);
            return c;
        };
        const halo = circle({ r: 22, fill: '#2563eb', opacity: 0 });
        const pen = circle({ r: 9, fill: '#fff', stroke: 'url(#intro-logo-arcs-ink)', 'stroke-width': 5, opacity: 0 });
        logo.append(halo, pen);
        svg.appendChild(logo);
        overlay.appendChild(svg);

        const base = logo.querySelector('.logo-base');
        const arcs = logo.querySelector('.logo-arcs');
        const [ink, glow] = logo.querySelectorAll('.logo-letters > g');
        if (!base || !arcs || !ink || !glow || ink.children.length !== glow.children.length) {
            overlay.remove();
            return;
        }
        // The outline runs from the right end of its base, leftwards, then up over the arcs.
        const LB = base.getTotalLength();
        const LA = arcs.getTotalLength();
        const letters = [...ink.children].map((path, i) => ({
            paths: [path, glow.children[i]],
            length: path.getTotalLength()
        }));

        // Show the first `upTo` of a path, measured along it (from the start of the outline).
        function showPart(path, length, upTo) {
            const n = Math.min(length, upTo);
            if (n <= 0.01) {
                path.style.visibility = 'hidden';
                return;
            }
            path.style.visibility = '';
            path.style.strokeDasharray = `${n.toFixed(2)} ${(length * 2 + 10).toFixed(0)}`;
        }
        const pointAt = (l) => (l <= LB
            ? base.getPointAtLength(Math.max(0, l))
            : arcs.getPointAtLength(Math.min(LA, l - LB)));

        // A letter written up to the share f of its stroke.
        function writeLetter(letter, f) {
            for (const path of letter.paths) {
                if (f >= 1) {
                    path.style.strokeDasharray = 'none';
                } else {
                    path.style.strokeDasharray = `${letter.length} ${letter.length}`;
                    path.style.strokeDashoffset = String(letter.length * (1 - f));
                }
                path.style.opacity = f > 0 ? '1' : '0';
            }
        }

        // The logo at scale s, its middle at (x, y) in the window.
        function place(s, x, y) {
            const tx = (x - CX * s).toFixed(2);
            const ty = (y - CY * s).toFixed(2);
            logo.setAttribute('transform', `translate(${tx} ${ty}) scale(${s.toFixed(5)})`);
        }

        function render(t) {
            const W = window.innerWidth;
            const H = window.innerHeight;
            // In the middle, about three eighths of the window wide, as in the mock-ups.
            const s0 = Math.max(0.05, Math.min((W * 0.375) / vb.width, (H * 0.38) / vb.height, 1.25));

            const traced = inOut(seg(t, OUTLINE)) * (LB + LA);
            showPart(base, LB, traced);
            showPart(arcs, LA, traced - LB);
            let penOpacity = 0;
            if (traced > 0 && t < PEN_GONE) penOpacity = t < OUTLINE[1] ? 1 : 1 - seg(t, [OUTLINE[1], PEN_GONE]);
            if (penOpacity > 0) {
                const q = pointAt(traced);
                for (const c of [pen, halo]) {
                    c.setAttribute('cx', q.x.toFixed(2));
                    c.setAttribute('cy', q.y.toFixed(2));
                }
            }
            pen.setAttribute('opacity', penOpacity.toFixed(3));
            halo.setAttribute('opacity', (penOpacity * 0.18).toFixed(3));

            letters.forEach((letter, i) => {
                const from = LETTER_FIRST + i * LETTER_STEP;
                writeLetter(letter, sine(seg(t, [from, from + LETTER_TIME])));
            });

            const flight = seg(t, FLIGHT);
            if (flight > 0) {
                // To the header logo, wherever the header has put it by now. Chromium paints that SVG
                // from a whole device pixel (14 px at 125 % is 17.5 and becomes 18): so does the copy,
                // or it would land half a pixel off.
                const r = brand.getBoundingClientRect();
                const dpr = window.devicePixelRatio || 1;
                const left = Math.round(r.left * dpr) / dpr;
                const top = Math.round(r.top * dpr) / dpr;
                const s1 = Math.max(0.01, Math.min(r.width / vb.width, r.height / vb.height));
                const p = inOut(flight);
                place(s0 * (s1 / s0) ** p,
                    lerp(W / 2, left + r.width / 2, p),
                    lerp(H / 2, top + r.height / 2, out3(flight)));
            } else {
                place(s0, W / 2, H / 2);
            }
            overlay.style.backgroundColor = `rgba(255, 255, 255, ${(1 - sine(seg(t, REVEAL))).toFixed(3)})`;
        }

        let start = null;
        let frameId = 0;
        let watchdog = 0;
        let done = false;

        function finish(fade) {
            if (done) return;
            done = true;
            cancelAnimationFrame(frameId);
            clearInterval(watchdog);
            window.removeEventListener('keydown', onKey, true);
            document.removeEventListener('visibilitychange', onVisibility);
            brand.style.visibility = '';
            if (!fade) {
                overlay.remove();
                return;
            }
            overlay.classList.add('intro-leaving');
            setTimeout(() => overlay.remove(), 250);
        }

        function frame(now) {
            if (done) return;
            try {
                if (start === null) {
                    // the clock starts with the first frame: the page is painted, the window shows
                    start = now;
                    overlay.style.animation = 'none'; // the CSS fallback is for a page without this script
                    brand.style.visibility = 'hidden'; // the flying copy lands in its place
                    // should frames stop coming while the window is visible
                    watchdog = setInterval(() => {
                        if (performance.now() - start > DURATION + 1500) finish(false);
                    }, 1000);
                }
                const t = now - start;
                render(Math.min(t, DURATION));
                if (t >= DURATION) {
                    finish(false);
                    return;
                }
            } catch (e) {
                console.error('[intro]', e);
                finish(false);
                return;
            }
            frameId = requestAnimationFrame(frame);
        }

        // The key that skips does nothing else in the window.
        function onKey(e) {
            e.preventDefault();
            e.stopImmediatePropagation();
            finish(true);
        }
        function onVisibility() {
            if (document.hidden && start !== null) finish(false);
        }
        overlay.addEventListener('pointerdown', () => finish(true));
        window.addEventListener('keydown', onKey, true);
        document.addEventListener('visibilitychange', onVisibility);

        render(0);
        frameId = requestAnimationFrame(frame);
    }
})();
