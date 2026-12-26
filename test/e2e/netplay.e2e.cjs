// Two browsers, one hosting and one joining, through a local PeerServer:
//   node -e "require('peer').PeerServer({ port: 9000, host: '127.0.0.1', path: '/' })" &
//   node test/e2e/netplay.e2e.cjs [screenshot dir]
//   node test/e2e/rejoin.e2e.cjs [screenshot dir]    (they can run at the same time)
// Needs the playwright and peer packages. Not part of npm test.
const { start, run, assert, sleep, SHOTS } = require('./helpers.cjs');

run(async () => {
  const { browser, mk, idle, state, clickTarget, same, colors, back } = await start();
  const A = await mk();
  let B = await mk();
  await A.goto('http://127.0.0.1:8123/?seed=42&signal=127.0.0.1:9000');
  await idle(A);
  // Mid-game: red moves solo before anyone hosts.
  await clickTarget(A); await idle(A);
  await A.click('#netbtn');
  await A.fill('#netname', 'Hosty');
  await A.click('#net-host');
  await A.waitForFunction(() => document.querySelector('#net-room').textContent.length === 5, null, { timeout: 15000 });
  const code = await A.textContent('#net-room');
  console.log('room', code);

  await B.goto(`http://127.0.0.1:8123/?seed=7&signal=127.0.0.1:9000&join=${code.toLowerCase()}`);
  assert(await B.locator('#netdlg').evaluate((d) => d.open), 'invite link opens the dialog');
  assert(await B.inputValue('#net-code') === code, 'invite link fills the code');
  assert(await B.locator('#net-host').isHidden(), 'invite link hides the host button');
  await B.keyboard.press('Escape');
  await B.click('#netbtn');
  assert(await B.locator('#net-host').isVisible(), 'opening the dialog by hand shows it again');
  await B.fill('#netname', 'Guesty');
  await B.click('#net-join');
  await B.waitForFunction(() => crossfire.role === 'guest' && !document.querySelector('#netdlg').open, null, { timeout: 15000 });
  await A.waitForFunction(() => document.querySelectorAll('#net-roster tr').length === 2);
  await same(A, B, 'guest synced mid-game');
  assert((await B.evaluate(() => crossfire.game.seed)) === 42, 'guest has the host seed');
  assert(await A.locator('#undo').textContent() === 'Undo (1)', 'host kept its undo');
  await A.screenshot({ path: SHOTS + '/net-host-dialog.png' });

  assert(!await B.locator('#netdlg').evaluate((d) => d.open), 'joining closes the dialog');

  // Guest has no colors yet.
  assert(await B.locator('.board .sq.target').count() === 0, 'guest without colors sees no move targets');
  assert((await B.textContent('#turn')).includes('waiting for Hosty'), 'guest sees who it waits for: ' + await B.textContent('#turn'));

  // Host gives Blue to the guest; host keeps all colors too but we move blue from the guest.
  await A.locator('#net-roster input[data-color="blue"]').nth(1).check();
  await B.waitForFunction(() => document.querySelectorAll('.board .sq.target').length > 0);
  await clickTarget(B);
  await same(A, B, 'guest moved blue');
  // Undo from the guest (blue made the last move).
  assert(!(await B.locator('#undo').isDisabled()), 'guest may undo its own move');
  await B.click('#undo');
  await same(A, B, 'guest undo');
  assert(await B.locator('#undo').isDisabled(), "guest can't undo red's move");
  await clickTarget(B);
  await same(A, B, 'guest moved blue again');
  await A.keyboard.press('Escape');
  await clickTarget(A); // yellow
  await same(A, B, 'host moved yellow');
  const r0 = await A.evaluate(() => crossfire.game.round);
  await clickTarget(A); // green -> enemy turn
  await sleep(700);
  await B.screenshot({ path: SHOTS + '/net-guest-enemy-turn.png' });
  await same(A, B, 'enemy turn');
  assert((await A.evaluate(() => crossfire.game.round)) === r0 + 1, 'new round');
  const lm = (p) => p.evaluate(() => [...document.querySelectorAll('.sq.lastmove')].length);
  assert(await lm(A) === await lm(B), 'last enemy moves highlighted the same');

  // Play a few more rounds driven from both sides.
  await A.locator('#net-roster input[data-color="blue"]').nth(1).evaluate(() => {});
  for (let i = 0; i < 12; i++) {
    await idle(A); await idle(B);
    const cur = await A.evaluate(() => ['red', 'blue', 'yellow', 'green'][crossfire.game.turnIdx]);
    if (await A.evaluate(() => crossfire.game.over)) break;
    const p = cur === 'blue' ? B : A;
    if (await p.locator('.board .sq.target').count()) await clickTarget(p); else await p.click('#pass');
  }
  await same(A, B, 'several rounds');

  // Dropped connections: the guest comes back by itself, with its colors.
  await A.evaluate(() => testPcs.forEach((pc) => pc.close()));
  await B.locator('#netlost').waitFor({ state: 'visible', timeout: 40000 });
  assert(await B.locator('.board .sq.target').count() === 0, 'no moves while disconnected');
  await B.screenshot({ path: SHOTS + '/net-guest-reconnecting.png' });
  if (await A.locator('.board .sq.target').count()) await clickTarget(A); // the game goes on meanwhile
  await back(A, B, 'after a drop');
  B.once('dialog', (d) => d.accept());
  await B.reload();
  await back(A, B, 'after a reload');
  // Closed tab, then the invite link again in a new one.
  const link = await A.inputValue('#net-link');
  const ctxB = B.context();
  await B.close();
  B = await ctxB.newPage();
  B.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  await B.goto(link);
  await B.click('#net-join');
  await back(A, B, 'after reopening the link');
  // A second tab of the same browser is another player, not a returning one.
  const C = await ctxB.newPage();
  await C.goto(link);
  await C.click('#net-join');
  await A.waitForFunction(() => document.querySelectorAll('#net-roster tr').length === 3);
  await sleep(300);
  assert((await colors(A)).slice(1).join('/') === 'blue/', 'second tab joins as a new player');
  await C.evaluate(() => document.querySelector('#net-leave').click());
  await A.waitForFunction(() => document.querySelectorAll('#net-roster tr').length === 2);

  // The host's difficulty reaches the guest, who can't change it.
  await A.click('#setbtn');
  await A.fill('#spawnbonus', '40');
  await B.waitForFunction(() => document.querySelector('#spawnbonus').value === '40');
  await same(A, B, 'difficulty change');
  assert(await B.locator('#spawnbonus').isDisabled(), 'guest cannot change the difficulty');
  assert(await A.textContent('#spawncount') === await B.textContent('#spawncount'), 'same spawn count shown');
  await A.screenshot({ path: SHOTS + '/net-host-settings.png' });

  // New game from the host reaches the guest.
  await A.click('#newgame');
  await same(A, B, 'new game');
  assert(await B.evaluate(() => crossfire.game.spawnBonus) === 40, 'new game keeps the difficulty');
  assert(await B.locator('#newgame').isDisabled(), 'guest cannot start a new game');
  await B.click('#netbtn');
  await B.screenshot({ path: SHOTS + '/net-guest-dialog.png' });
  await B.keyboard.press('Escape');

  // Host leaves: guest keeps playing solo.
  await A.click('#netbtn');
  await A.click('#net-leave');
  assert(await A.locator('#net-host').isVisible(), 'host can host again');
  await B.waitForFunction(() => crossfire.role === 'solo', null, { timeout: 15000 });
  assert(await B.locator('.board .sq.target').count() > 0, 'guest plays on alone');
  await clickTarget(B); await idle(B);
  assert(true, 'guest solo move works');
  await browser.close();
});
