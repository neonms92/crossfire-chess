// Shared by the browser tests: pages that load the site from this checkout, and checks on the game.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const SHOTS = process.argv[2] || '/tmp/e2e';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('FAIL: ' + m); console.log('ok -', m); }

// Returns the helpers, with a fresh browser.
async function start() {
  const browser = await chromium.launch({ args: ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessChecks'] });
  const mk = async () => {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1 });
    await ctx.route('http://127.0.0.1:8123/**', (route) => {
      let p = new URL(route.request().url()).pathname; if (p === '/') p = '/index.html';
      const f = path.join(ROOT, p);
      if (!fs.existsSync(f)) return route.fulfill({ status: 404, body: '' });
      route.fulfill({ status: 200, contentType: types[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
    });
    // Keep hold of the page's WebRTC connections, so the test can cut them.
    await ctx.addInitScript(() => {
      const Real = window.RTCPeerConnection, pcs = window.testPcs = [];
      window.RTCPeerConnection = class extends Real { constructor(...a) { super(...a); pcs.push(this); } };
    });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
    return page;
  };
  const idle = (p) => p.waitForFunction(() => window.crossfire && !window.crossfire.busy && !document.querySelector('#turn').textContent.includes('…'), null, { timeout: 20000 });
  const state = (p) => p.evaluate(() => JSON.stringify({ pieces: crossfire.game.pieces, turn: crossfire.game.turnIdx, round: crossfire.game.round, dust: crossfire.game.dust, log: crossfire.game.log, undo: document.querySelector('#undo').textContent }));
  const domPieces = (p) => p.evaluate(() => [...document.querySelectorAll('#pieces .pc')].map((e) => e.style.left + e.style.top + e.textContent).sort().join('|'));
  const clickTarget = async (p) => { await p.locator('.board .sq.target').first().click(); };
  const same = async (a, b, what) => {
    await idle(a); await idle(b);
    await sleep(100);
    assert(await state(a) === await state(b), what + ': same game');
    assert(await domPieces(a) === await domPieces(b), what + ': same pieces on screen');
  };
  const hosting = (p) => p.waitForFunction(() => crossfire.role === 'host' && document.querySelector('#netbtn').classList.contains('live'), null, { timeout: 40000 });
  const colors = (p) => p.evaluate(() => [...document.querySelectorAll('#net-roster tr')].map((r) => [...r.querySelectorAll('input:checked')].map((i) => i.dataset.color).join()));
  // Guest B is back in host A's room by itself, with its colors.
  const back = async (A, B, what) => {
    await B.waitForFunction(() => crossfire.role === 'guest' && document.querySelector('#netlost').hidden && document.querySelectorAll('#net-roster tr').length === 2, null, { timeout: 40000 });
    await A.waitForFunction(() => document.querySelectorAll('#net-roster tr').length === 2);
    await sleep(300);
    await same(A, B, what);
    const c = await colors(A);
    assert(c[1] === 'blue', what + ': guest still has blue (' + c.join(' / ') + ')');
    assert((await colors(B))[1] === 'blue', what + ': and knows it');
  };
  return { browser, mk, idle, state, clickTarget, same, hosting, colors, back };
}

const run = (test) => test().then(() => { console.log('ALL OK'); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
module.exports = { start, run, assert, sleep, SHOTS };
