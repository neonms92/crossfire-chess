// The host's own room: reloads, crashes, joining your own code, and changing the code.
// Run it like netplay.e2e.cjs.
const { start, run, assert, sleep, SHOTS } = require('./helpers.cjs');

run(async () => {
  const { browser, mk, idle, state, clickTarget, same, hosting, back } = await start();
  const A = await mk();
  const B = await mk();
  await A.goto('http://127.0.0.1:8123/?seed=42&signal=127.0.0.1:9000');
  await idle(A);
  await A.click('#netbtn');
  await A.click('#net-host');
  await hosting(A);
  const code = await A.textContent('#net-room');
  await B.goto(await A.inputValue('#net-link'));
  await B.fill('#netname', 'Guesty');
  await B.click('#net-join');
  await A.waitForFunction(() => document.querySelectorAll('#net-roster tr').length === 2);
  await A.locator('#net-roster input[data-color="blue"]').nth(1).check();
  await A.keyboard.press('Escape');

  // The host's page reloads: same room, same game, same colors, and the guest comes back by itself.
  await clickTarget(A);
  await same(A, B, 'before the host reloads');
  const before = await state(A);
  A.on('dialog', (d) => d.accept());
  await A.reload();
  await B.waitForFunction(() => document.querySelector('#netlost-text').textContent.includes('host is away'), null, { timeout: 5000 });
  assert(await B.evaluate(() => crossfire.role) === 'guest', 'guest waits for the host');
  await B.screenshot({ path: SHOTS + '/net-guest-waiting.png' });
  await hosting(A);
  await idle(A);
  assert(await state(A) === before, 'host reload keeps the game and its undo');
  assert(await A.textContent('#net-room') === code, 'and the room code');
  await back(A, B, 'after the host reloads');
  await clickTarget(B);
  await same(A, B, 'guest moves in the reopened room');

  // The host's browser crashes: the server still holds the code, and the host comes back in a new tab.
  const ctxA = A.context();
  const token = await A.evaluate(() => JSON.parse(localStorage.getItem('crossfire.myRoom')).token);
  const ghost = async (tok) => {
    const ws = new WebSocket(`ws://127.0.0.1:9000/peerjs?key=peerjs&id=crossfire-chess-${code}&token=${tok}`);
    const first = await new Promise((r, j) => { ws.onmessage = (e) => r(JSON.parse(e.data).type); ws.onerror = j; });
    assert(first === 'OPEN', 'a stale registration holds the code');
    return ws;
  };
  // A real renderer crash: the page gets no chance to say goodbye.
  const crash = async (page, tok) => {
    const gone = page.waitForEvent('crash');
    page.goto('chrome://crash').catch(() => {});
    await gone;
    await sleep(500);
    return ghost(tok);
  };
  const newTab = async (url) => {
    const p = await ctxA.newPage();
    p.on('pageerror', (e) => console.log('PAGEERROR', e.message));
    p.on('dialog', (d) => d.accept());
    await p.goto(url);
    return p;
  };
  const home = 'http://127.0.0.1:8123/?signal=127.0.0.1:9000';
  await crash(A, token);
  await B.locator('#netlost').waitFor({ state: 'visible', timeout: 40000 });
  assert(await B.evaluate(() => crossfire.role) === 'guest', 'the guest notices the crash and waits');
  let A2 = await newTab(home);
  await A2.locator('#netsaved').waitFor({ state: 'visible' });
  assert((await A2.textContent('#netsaved')).includes(code), 'a new tab offers to reopen the room');
  assert(await A2.evaluate(() => crossfire.role) === 'solo', 'but does not reopen it by itself');
  await A2.screenshot({ path: SHOTS + '/net-host-offer.png' });
  await A2.click('#netbtn');
  await A2.screenshot({ path: SHOTS + '/net-host-reopen-dialog.png' });
  await A2.fill('#net-code', code);
  await A2.click('#net-join'); // joining the host's own code
  await hosting(A2);
  await B.waitForFunction(() => document.querySelector('#netlost').hidden, null, { timeout: 40000 });
  await same(A2, B, 'host joined its own code after a crash');

  // Same again, but the server has the code under someone else's name: keep trying until it's free.
  const other = await crash(A2, 'somebody-else');
  const link2 = `${home}&join=${code}`;
  A2 = await newTab(link2);
  await A2.waitForFunction(() => document.querySelector('#netlost-text').textContent.includes('still taken'), null, { timeout: 15000 });
  assert(await A2.evaluate(() => crossfire.role) === 'host', 'the host already has the game back');
  other.close();
  await hosting(A2);
  await B.waitForFunction(() => document.querySelector('#netlost').hidden, null, { timeout: 40000 });
  await same(A2, B, "host opened its own link, once the code was free");

  // The host's link in another tab, while the room is open: a guest, never a second host.
  const A3 = await newTab(link2);
  await A3.waitForFunction(() => crossfire.role === 'guest' && document.querySelectorAll('#net-roster tr').length === 3, null, { timeout: 20000 });
  assert(await A2.evaluate(() => crossfire.role) === 'host', 'own link in a second tab joins as a guest');
  await A3.evaluate(() => document.querySelector('#net-leave').click());
  await A3.close();
  const A4 = await newTab(home);
  await sleep(500);
  assert(await A4.locator('#netsaved').isHidden(), 'no offer to reopen while another tab hosts');
  await A4.click('#netbtn');
  await A4.click('#net-host');
  await A4.waitForFunction(() => document.querySelector('#net-status').textContent.includes('another tab'));
  await A4.close();
  await A2.waitForFunction(() => document.querySelectorAll('#net-roster tr').length === 2, null, { timeout: 40000 });

  // New code: players stay, the old code stops working, and everyone knows the new one.
  await A2.click('#netbtn');
  await A2.click('#net-newcode');
  assert(await A2.textContent('#net-room') === code, 'a new code takes a second click');
  await A2.screenshot({ path: SHOTS + '/net-host-newcode.png' });
  await A2.click('#net-newcode');
  await A2.waitForFunction((c) => document.querySelector('#net-room').textContent !== c, code);
  const code2 = await A2.textContent('#net-room');
  await B.waitForFunction((c) => document.querySelector('#net-room').textContent === c, code2);
  assert(await B.evaluate(() => crossfire.role) === 'guest' && await B.locator('#netlost').isHidden(), 'the guest stays connected');
  await A2.keyboard.press('Escape');
  const D = await mk();
  await D.goto(link2);
  await D.click('#net-join');
  await D.waitForFunction(() => document.querySelector('#net-status').textContent.includes('no room with that code'), null, { timeout: 20000 });
  assert(true, 'the old code finds no room');
  await D.close();
  const cur = async () => (await A2.locator('.board .sq.target').count() ? A2 : B);
  await clickTarget(await cur());
  await same(A2, B, 'the game goes on under the new code');
  await A2.reload();
  await hosting(A2);
  assert(await A2.textContent('#net-room') === code2, 'the new code sticks');
  await B.waitForFunction(() => document.querySelector('#netlost').hidden, null, { timeout: 40000 });
  await same(A2, B, 'guest follows to the new code after a reload');
  // Stop hosting ends the room for good, but not its code.
  await A2.click('#netbtn');
  await A2.click('#net-leave');
  await B.waitForFunction(() => crossfire.role === 'solo', null, { timeout: 15000 });
  await A2.reload();
  await idle(A2);
  await sleep(300);
  assert(await A2.evaluate(() => crossfire.role) === 'solo' && await A2.locator('#netsaved').isHidden(), 'an ended room stays ended');
  await A2.click('#netbtn');
  assert(await A2.textContent('#net-mycode') === code2, 'and the code is kept for next time');
  await A2.click('#net-host');
  await hosting(A2);
  assert(await A2.textContent('#net-room') === code2, 'hosting again uses it');
  await browser.close();
});
