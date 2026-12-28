/*
 * Lightkeeper's check: the server's validation, its guards and the remote-key
 * map, against the stand-in TV in test/fake-tv. Run with `node test/check.js`.
 */
'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
// Every process a check starts is stopped when the checks end, also after a failed
// assertion, Ctrl-C or a hang: a server left running keeps its port, and the output
// it shares, so `node test/check.js | tail` never ends.
var children = [];
function spawn() { var c = require('child_process').spawn.apply(null, arguments); children.push(c); return c; }
process.on('exit', function () { children.forEach(function (c) { c.kill(); }); });
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(function (s) { process.on(s, function () { process.exit(1); }); });
setTimeout(function () { console.error('check: no end after a minute'); process.exit(1); }, 60000).unref();

var FAKE = path.join(__dirname, 'fake-tv');
var RUNNING = path.join(FAKE, 'running'); // the fake TV's open apps
var BACKGROUNDS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'index.json'), 'utf8')).map(function (b) { return b.id; });
var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lightkeeper-'));
var env = {
  LIGHTKEEPER_DATA: path.join(tmp, 'data'),
  LIGHTKEEPER_TVWEB: path.join(tmp, 'tvweb'),
  LIGHTKEEPER_HOOK: path.join(tmp, 'hook'),
  LIGHTKEEPER_LUNA_SEND: path.join(FAKE, 'luna-send'),
  LIGHTKEEPER_KEY_FILTERS: path.join(FAKE, 'KeyFilters'),
  LIGHTKEEPER_PORT: '18090',
  LIGHTKEEPER_PORT_FILE: path.join(tmp, 'port'),
  LIGHTKEEPER_SESSION: path.join(tmp, 'session'), // the boot hook's mark for each time the TV is on
  LIGHTKEEPER_DF: path.join(tmp, 'df'), // df, answering with the free space in tmp/df-free, in KB
  LIGHTKEEPER_OWN: path.join(tmp, 'own'), // the copies for the Home, in the app's own/ on a TV
  LIGHTKEEPER_KEY_RECHECK: '0', // the key status asks the TV again at every read, not once a minute
  LIGHTKEEPER_VIDEO: path.join(tmp, 'video'), // the video background, never this computer's /media
  LIGHTKEEPER_KEY_TEST: path.join(tmp, 'keytest'), // the remote's test, never the TV's /tmp
  LIGHTKEEPER_KEYBINDS: path.join(tmp, 'lginputhook', 'keybinds.json') // Input Hook's, never this computer's /home
};
fs.writeFileSync(env.LIGHTKEEPER_DF, '#!/bin/sh\necho "Filesystem 1K-blocks Used Available Use% Mounted on"\n' +
  'echo "/dev/fake 20971520 1 $(cat ' + path.join(tmp, 'df-free') + ') 1% /var"\n', { mode: 493 });
fs.writeFileSync(path.join(tmp, 'df-free'), '10485760'); // 10 GB
fs.mkdirSync(env.LIGHTKEEPER_TVWEB);
fs.writeFileSync(path.join(env.LIGHTKEEPER_TVWEB, 'tvweb.js'), '');
fs.writeFileSync(path.join(env.LIGHTKEEPER_TVWEB, 'tvwebctl'), '#!/bin/sh\n', { mode: 493 });
fs.writeFileSync(env.LIGHTKEEPER_HOOK, '');
Object.keys(env).forEach(function (k) { process.env[k] = env[k]; });
try { fs.unlinkSync(path.join(FAKE, 'calls.log')); } catch (e) {}
try { fs.unlinkSync(path.join(FAKE, 'chain-has-filter')); } catch (e) {}
['inputs', 'refuse-input'].forEach(function (f) { try { fs.unlinkSync(path.join(FAKE, f)); } catch (e) {} });

var s = require('../app/service/server.js');

// Validation: good values pass cleaned, anything else refuses the change.
var keys = ['red', 'netflix'];
assert.deepEqual(s.validate({ clock: '12', veil: 42.4, openAtPowerOn: false }, keys), { clock: '12', veil: 42, openAtPowerOn: false });
assert.equal(s.DEFAULTS.openApps, false); // the Home looks as before until it is turned on
assert.equal(s.DEFAULTS.homeOnly, false); // LG keeps the Home key on webOS 2 and 3 until turned on
assert.deepEqual(s.validate({ homeOnly: true }, []), { homeOnly: true }); assert.equal(s.validate({ homeOnly: 1 }, []), 'homeOnly');
assert.equal(s.DEFAULTS.keepInMemory, false); // launched as up to 1.1.6 until turned on (#29)
assert.deepEqual(s.validate({ keepInMemory: true }, []), { keepInMemory: true }); assert.equal(s.validate({ keepInMemory: 'true' }, []), 'keepInMemory');
// The tile selected at start, the last opened as up to 1.0.8, or the first; the gear shown unless hidden.
assert.equal(s.DEFAULTS.startTile, 'last'); assert.equal(s.DEFAULTS.hideGear, false);
// The clock and weather on the left, as always, or on the right.
assert.equal(s.DEFAULTS.clockSide, 'left');
assert.equal(s.DEFAULTS.cityTime, false); // the clock is the TV's until turned on
assert.deepEqual(s.validate({ cityTime: true }, keys), { cityTime: true });
assert.equal(s.validate({ cityTime: 'yes' }, keys), 'cityTime');
assert.deepEqual(s.validate({ clockSide: 'right' }, keys), { clockSide: 'right' });
assert.deepEqual(s.validate({ clockSide: 'left' }, keys), { clockSide: 'left' });
['centre', 'Right', '', null, 1].forEach(function (v) { assert.equal(s.validate({ clockSide: v }, keys), 'clockSide', JSON.stringify(v)); });
// The key's recheck: failed is asked again too, once a minute; after an hour of pending in a row it stops
// until the key changes or the server restarts; a recheck interval that is not a number is a minute.
var MIN = 60000, HOUR = 3600000, T = 1e12;
assert.ok(s.recheckDue('failed', 'home', T + MIN, T, 0, MIN));
assert.ok(!s.recheckDue('failed', 'home', T + MIN - 1, T, 0, MIN));
assert.ok(s.recheckDue('noglasshouse', 'home', T + MIN, T, 0, MIN));
assert.ok(!s.recheckDue('active', 'home', T + MIN, T, 0, MIN) && !s.recheckDue('failed', 'none', T + MIN, T, 0, MIN));
assert.ok(s.recheckDue('pending', 'home', T + HOUR - 1, T + HOUR - MIN - 1, T, MIN));
assert.ok(!s.recheckDue('pending', 'home', T + HOUR, T + HOUR - MIN, T, MIN));
assert.ok(!s.recheckDue('pending', 'home', T + 5 * HOUR, T + HOUR - MIN, T, MIN));
assert.equal(s.recheckEvery(undefined), MIN); assert.equal(s.recheckEvery('soon'), MIN); assert.equal(s.recheckEvery(''), MIN);
assert.equal(s.recheckEvery('0'), 0); assert.equal(s.recheckEvery('5000'), 5000);
// A PNG's size from its header; null for anything else.
assert.deepEqual(s.pngSize(fs.readFileSync(path.join(__dirname, '..', 'app', 'logos', 'skyq.png'))), { width: 647, height: 236 });
assert.equal(s.pngSize(fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'godrevy.jpg'))), null);
assert.equal(s.pngSize(null), null);
// Where each digit's ink ends, for every style the clock has, with the "M" of AM/PM.
var logosDx = (function () { var ctx = {}; require('vm').runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'logos.js'), 'utf8'), ctx); return ctx.RIENTRO_DX; })();
['thin', 'bold', 'classic', 'mono', 'rounded', 'digital'].forEach(function (st) {
  assert.ok(logosDx[st] && logosDx[st].length === 11 && logosDx[st].every(function (x) { return x >= 0 && x < 0.2; }), st);
});
assert.deepEqual(s.validate({ startTile: 'first', hideGear: true }, keys), { startTile: 'first', hideGear: true });
['second', '', null, 1].forEach(function (v) { assert.equal(s.validate({ startTile: v }, keys), 'startTile'); });
['yes', 0].forEach(function (v) { assert.equal(s.validate({ hideGear: v }, keys), 'hideGear'); });

// A random background: off by default, any of the pool but never the last one, none from fewer than two.
assert.equal(s.DEFAULTS.randomBackground, false); assert.equal(s.DEFAULTS.backgroundPool, null);
for (var r = 0; r < 300; r++) { var last = ['a', 'b', 'c'][r % 3]; assert.notEqual(s.pickBackground(['a', 'b', 'c'], last), last); }
assert.equal(s.pickBackground(['a', 'b'], 'a'), 'b');
assert.equal(s.pickBackground(['a', 'b'], null, function () { return 0.99; }), 'b');
assert.equal(s.pickBackground(['a'], null), null); assert.equal(s.pickBackground([], 'a'), null);
assert.deepEqual(s.validate({ randomBackground: true, backgroundPool: ['night', 'dawn'] }, keys), { randomBackground: true, backgroundPool: ['night', 'dawn'] });
assert.equal(s.validate({ backgroundPool: ['night', 'custom'] }, keys), 'backgroundPool'); // 1.0.8's first try, never released
assert.deepEqual(s.validate({ backgroundPool: null }, keys), { backgroundPool: null });
['yes', 1].forEach(function (v) { assert.equal(s.validate({ randomBackground: v }, keys), 'randomBackground'); });
[['nope'], ['night', 'night'], 'night', {}].forEach(function (v) { assert.equal(s.validate({ backgroundPool: v }, keys), 'backgroundPool', JSON.stringify(v)); });
// Changed every few minutes as well (#24): off by default, at one of six intervals, the shortest thirty seconds; due once the time has gone by,
// or when the clock went back or the last pick has no time, as one 1.1.1 kept.
assert.equal(s.DEFAULTS.backgroundEvery, 0);
[0, 0.5, 1, 5, 10, 30, 60].forEach(function (v) { assert.deepEqual(s.validate({ backgroundEvery: v }, keys), { backgroundEvery: v }); });
[2, 15, 120, -1, 1.5, 0.25, '0.5', '5', null, true, [5]].forEach(function (v) { assert.equal(s.validate({ backgroundEvery: v }, keys), 'backgroundEvery', JSON.stringify(v)); });
assert.ok(!s.bgDue(MIN, T, T + MIN - 1)); assert.ok(s.bgDue(MIN, T, T + MIN)); assert.ok(s.bgDue(MIN, T, T + 5 * HOUR));
assert.ok(!s.bgDue(0.5 * MIN, T, T + MIN / 2 - 1), 'thirty seconds'); assert.ok(s.bgDue(0.5 * MIN, T, T + MIN / 2), 'thirty seconds');
assert.ok(!s.bgDue(0, T, T + 5 * HOUR), 'off'); assert.ok(s.bgDue(MIN, T, T - 1), 'clock set back'); assert.ok(s.bgDue(MIN, undefined, T), 'no time');
assert.equal(s.DEFAULTS.tvInput, false); // not among the TV's inputs until turned on
assert.deepEqual(s.validate({ tvInput: true }, keys), { tvInput: true });
['true', 1, null].forEach(function (v) { assert.equal(s.validate({ tvInput: v }, keys), 'tvInput', JSON.stringify(v)); });
assert.deepEqual(s.validate({ openApps: true }, keys), { openApps: true });
assert.equal(s.validate({ openApps: 'true' }, keys), 'openApps');
assert.deepEqual(s.validate({ tiles: [{ id: 'netflix', title: '  Netflix \n' }] }, keys), { tiles: [{ id: 'netflix', title: 'Netflix' }] });
assert.equal(s.validate({ tiles: [{ id: '../etc', title: 'x' }] }, keys), 'tiles');
assert.equal(s.validate({ tiles: [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }] }, keys), 'tiles');
assert.equal(s.validate({ veil: 101 }, keys), 'veil');
assert.equal(s.validate({ key: 'power' }, keys), 'key');
assert.deepEqual(s.validate({ port: 8091 }, keys), { port: 8091 });
// The clock's style and size: only these values; Jost 200 at the medium size unless chosen.
['thin', 'classic', 'bold', 'mono', 'rounded', 'digital'].forEach(function (v) { assert.deepEqual(s.validate({ clockStyle: v }, keys), { clockStyle: v }); });
['small', 'medium', 'large'].forEach(function (v) { assert.deepEqual(s.validate({ clockSize: v }, keys), { clockSize: v }); });
['comic', '', 'Thin', 12, null].forEach(function (v) { assert.equal(s.validate({ clockStyle: v }, keys), 'clockStyle', String(v)); });
['huge', '', 2, null].forEach(function (v) { assert.equal(s.validate({ clockSize: v }, keys), 'clockSize', String(v)); });
assert.equal(s.DEFAULTS.clockStyle, 'thin'); assert.equal(s.DEFAULTS.clockSize, 'medium');
// Web page tiles: an id of their own and an http or https address.
var webTile = { id: 'web.k3x9', title: ' Meteo  ', url: 'https://www.meteo.it/oggi?citta=Stradella#ora' };
assert.deepEqual(s.validate({ tiles: [webTile] }, keys), { tiles: [{ id: 'web.k3x9', title: 'Meteo', url: webTile.url }] });
['javascript:alert(1)', 'ftp://example.com', 'https://', 'https://a b.com', 'https://x.com/"><b>', 'file:///etc/passwd',
 'https://x.com/' + new Array(500).join('a'), 42, null].forEach(function (u) {
  assert.equal(s.validate({ tiles: [{ id: 'web.k3x9', title: 'x', url: u }] }, keys), 'tiles', String(u));
});
assert.equal(s.validate({ tiles: [{ id: 'web.k3x9', title: 'x' }] }, keys), 'tiles'); // a web id needs its address
assert.equal(s.validate({ tiles: [{ id: 'netflix', title: 'x', url: 'https://netflix.com' }] }, keys), 'tiles'); // an app has none
assert.equal(s.validate({ tiles: [{ id: 'web.k3x9', title: 'x', url: 'https://a.it', device: 'tv' }] }, keys), 'tiles');
assert.equal(s.validate({ tiles: [{ id: 'web.k3x9', title: '', url: 'https://a.it' }] }, keys), 'tiles');
// A logo or icon picked for a tile, from the catalogue only; none means automatic.
assert.deepEqual(s.validate({ tiles: [{ id: 'com.amazoff.patcher', title: 'AmazOff', logo: 'xbox' }] }, keys),
  { tiles: [{ id: 'com.amazoff.patcher', title: 'AmazOff', logo: 'xbox' }] });
assert.deepEqual(s.validate({ tiles: [{ id: 'web.k3x9', title: 'x', url: 'https://a.it', logo: 'hdmi' }] }, keys).tiles[0].logo, 'hdmi');
assert.deepEqual(s.validate({ tiles: [{ id: 'com.webos.app.hdmi1', title: 'x', device: 'ps5', logo: 'arte' }] }, keys).tiles[0].logo, 'arte');
// One the server does not know, such as an uploaded logo taken away meanwhile, is dropped and the tile kept:
// refusing it blocked every save of the tiles until the page was reloaded.
['nope', '', 'XBOX', '__proto__', 'toString', 'up-00000000', 3, null].forEach(function (v) {
  assert.deepEqual(s.validate({ tiles: [{ id: 'netflix', title: 'x', logo: v }] }, keys), { tiles: [{ id: 'netflix', title: 'x' }] }, String(v));
});
assert.ok(Object.keys(s.CATALOG).length > 100 && s.CATALOG.hdmi && s.CATALOG.netflix && s.CATALOG.arte);
// Every background the app carries: 1920 × 1080 with a 384 × 216 copy, a credit, and a link for those not its own.
JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'index.json'), 'utf8')).forEach(function (b) {
  var dir = path.join(__dirname, '..', 'app', 'backgrounds');
  assert.ok(/^[a-z0-9-]+$/.test(b.id) && b.title && b.short && b.by && ['pd', 'cc0', 'ccbysa', 'rights', 'own'].indexOf(b.licence) !== -1, b.id);
  assert.ok(b.licence === 'own' || /^https:\/\//.test(b.link), b.id + ' link');
  assert.deepEqual(s.jpegSize(fs.readFileSync(path.join(dir, b.id + '.jpg'))), { width: 1920, height: 1080 }, b.id);
  assert.deepEqual(s.jpegSize(fs.readFileSync(path.join(dir, 'thumbs', b.id + '.jpg'))), { width: 384, height: 216 }, b.id + ' thumb');
});
// Each licence a background names has its words in the settings page.
['pd', 'cc0', 'ccbysa', 'rights', 'own'].forEach(function (l) {
  assert.ok(new RegExp('\\b' + l + ": '").test(fs.readFileSync(path.join(__dirname, '..', 'app', 'service', 'settings.html'), 'utf8')), l);
});

// Open apps the Home may close: those a tile could open, never Lightkeeper, an input,
// Live TV, an app kept hidden or LG's Home, even when LG lists it as visible.
var tvApps = [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' },
  { id: 'io.github.chiotas.lightkeeper', title: 'Lightkeeper' }, { id: 'com.webos.app.hdmi1', title: 'HDMI 1', visible: false },
  { id: 'com.webos.app.livetv', title: 'Live TV' }, { id: 'com.webos.app.membership', title: 'LG Account', visible: false },
  { id: 'com.webos.app.home', title: 'Home' }, { id: 'cdp-30', title: 'Plex' }];
var runningNow = { returnValue: true, running: ['youtube.leanback.v4', 'com.webos.app.home', 'io.github.chiotas.lightkeeper', 'com.webos.app.hdmi1',
  'com.webos.app.livetv', 'com.webos.app.membership', 'netflix', 'com.palm.service.something'].map(function (id) {
    return { id: id, appType: 'web', defaultWindowType: 'card', processid: '', webprocessid: '' }; // as a C1 answers
  }) };
assert.deepEqual(s.openApps(runningNow, tvApps), [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }]);
assert.deepEqual(s.openApps(null, tvApps), []);
assert.deepEqual(s.openApps({ running: [{ appId: 'netflix' }, null, 'netflix'] }, tvApps), []);
// A tile whose app the TV no longer lists (#19) is gone from the Home; none while the list is not
// known; never an input, Live TV, a web page or a Home Assistant tile, listed or not.
var tilesNow = ['netflix', 'com.spotify.app', 'cdp-30', 'com.webos.app.hdmi4', 'com.webos.app.livetv', 'web.k3x9', 'ha.light.sala']
  .map(function (id) { return { id: id, title: id }; });
assert.deepEqual(s.appsGone(tilesNow, tvApps), ['com.spotify.app']);
assert.deepEqual(s.appsGone(tilesNow, [{ id: 'netflix' }]), ['com.spotify.app', 'cdp-30']);
assert.deepEqual(s.appsGone(tilesNow, null), []);
assert.deepEqual(s.appsGone(null, tvApps), []);
// The TV's own Settings (#28): offered for a tile even when the TV lists it hidden, the first of its two ids only,
// under a name that is not Lightkeeper's own Settings; as the TV lists it where it is visible already.
var palmSet = { id: 'com.palm.app.settings', title: 'Settings', visible: false }, webosSet = { id: 'com.webos.app.settings', title: 'Settings', visible: false };
var offered = { id: 'com.palm.app.settings', title: 'LG Settings' }, choicesNow = s.appChoices(tvApps);
function settingsIn(apps) { return s.tileChoices(tvApps.concat(apps)).filter(function (a) { return /settings$/.test(a.id); }); }
assert.deepEqual(s.tileChoices(tvApps), choicesNow, 'a TV that lists none: as up to 1.1.5');
assert.deepEqual(s.tileChoices(null), []);
assert.deepEqual(s.tileChoices(tvApps.concat(palmSet)).map(function (a) { return a.title; }), ['Home', 'LG Settings', 'Netflix', 'Plex', 'YouTube'], 'by title, as the others');
assert.deepEqual(settingsIn([webosSet, palmSet]), [offered]);
assert.deepEqual(settingsIn(webosSet), [{ id: 'com.webos.app.settings', title: 'LG Settings' }]);
assert.deepEqual(settingsIn({ id: 'com.palm.app.settings', title: 'Settings' }), [{ id: 'com.palm.app.settings', title: 'Settings' }], 'visible already: once');
assert.deepEqual(settingsIn([palmSet, { id: 'com.webos.app.settings', title: 'Settings' }]), [{ id: 'com.webos.app.settings', title: 'Settings' }], 'the other one visible: that alone');
// Hidden, it is no tile of the first start's and never closed from the Home; its tile stays while the TV lists it.
assert.deepEqual(s.appChoices(tvApps.concat(palmSet)), choicesNow);
assert.deepEqual(s.openApps({ running: [{ id: 'com.palm.app.settings' }] }, tvApps.concat(palmSet)), []);
assert.deepEqual(s.appsGone([offered], tvApps.concat(palmSet)), []);
assert.deepEqual(s.appsGone([offered], tvApps), ['com.palm.app.settings']);
// Asked by the Home only: from the TV itself, by its file:// page or one on the TV's own servers.
function fromHome(addr, origin) { return s.fromHome({ socket: { remoteAddress: addr }, headers: origin === undefined ? {} : { origin: origin } }); }
assert.ok(fromHome('127.0.0.1', 'null') && fromHome('::ffff:127.0.0.1', 'null') && fromHome('::1', 'file://'));
assert.ok(fromHome('127.0.0.1') && fromHome('127.0.0.1', 'http://127.0.0.1:8091') && fromHome('127.0.0.1', 'http://localhost'));
assert.ok(fromHome('127.0.0.1', 'file://io.github.chiotas.lightkeeper-webos'), 'the Home on webOS 6');
assert.ok(fromHome('127.0.0.1', 'file://io.github.chiotas.lightkeeper'), 'the Home on webOS 3.9 (issue #13)');
assert.ok(!fromHome('127.0.0.1', 'file://io.github.chiotas.lightkeeper.evil') && !fromHome('192.168.0.20', 'file://io.github.chiotas.lightkeeper'));
assert.ok(!fromHome('127.0.0.1', 'file://other.app-webos') && !fromHome('192.168.0.20', 'file://io.github.chiotas.lightkeeper-webos'));
assert.ok(!fromHome('192.168.0.20', 'null') && !fromHome('192.168.0.20'), 'not from a phone');
assert.ok(!fromHome('127.0.0.1', 'https://evil.example') && !fromHome('127.0.0.1', 'http://127.0.0.1.evil.example') && !fromHome('127.0.0.1', 'http://192.168.0.53:8090'));

// Updates: versions compared by number, the manifest checked, the package checked against it.
assert.ok(s.newer('1.0.9', '1.0.10') && s.newer('1.0.5', '1.1') && !s.newer('1.0.5', '1.0.5') && !s.newer('1.0.6', '1.0.5'));
var REL = 'https://github.com/chiotas/lightkeeper/releases/';
var goodManifest = { version: '1.0.6', ipkUrl: REL + 'download/v1.0.6/x.ipk', ipkHash: { sha256: new Array(65).join('a') }, ipkSize: 3 };
assert.deepEqual(s.readManifest(JSON.stringify(goodManifest), REL), { version: '1.0.6', url: goodManifest.ipkUrl, sha256: new Array(65).join('a'), size: 3 });
assert.equal(typeof s.readManifest('<html>not found</html>', REL), 'string');
assert.equal(typeof s.readManifest(JSON.stringify({ version: '1.0.6', ipkUrl: 'https://example.com/x.ipk', ipkHash: { sha256: new Array(65).join('a') }, ipkSize: 3 }), REL), 'string');
assert.equal(typeof s.readManifest(JSON.stringify({ version: '1.0.6', ipkUrl: REL + '../x.ipk', ipkHash: { sha256: new Array(65).join('a') }, ipkSize: 3 }), REL), 'string');
assert.equal(typeof s.readManifest(JSON.stringify({ version: '1.0.6', ipkUrl: REL + 'x.ipk', ipkHash: { sha256: 'abc' }, ipkSize: 3 }), REL), 'string');
var pkg = path.join(tmp, 'pkg.ipk');
fs.writeFileSync(pkg, 'abc');
var abcSha = require('crypto').createHash('sha256').update('abc').digest('hex');
assert.equal(s.verifyIpk(pkg, { size: 3, sha256: abcSha }), null);
assert.ok(/sha256/.test(s.verifyIpk(pkg, { size: 3, sha256: new Array(65).join('b') })));
assert.ok(/bytes/.test(s.verifyIpk(pkg, { size: 4, sha256: abcSha })));
// update.sh: the TV's answer written for the page, installed or not; the package goes either way.
var UPDATE_SH = path.join(__dirname, '..', 'app', 'service', 'update.sh');
function runUpdater(lunaSend) {
  var st = path.join(tmp, 'update-status.json'), ipkFile = path.join(tmp, 'u.ipk');
  fs.writeFileSync(ipkFile, 'x');
  require('child_process').execFileSync('sh', [UPDATE_SH, ipkFile, '9.9.9'], { env: Object.assign({}, process.env, {
    LIGHTKEEPER_LUNA_SEND: lunaSend, LIGHTKEEPER_STATUS: st, LIGHTKEEPER_LOG: path.join(tmp, 'update.log'), LIGHTKEEPER_APPDIR: path.join(tmp, 'no-app') }) });
  assert.ok(!fs.existsSync(ipkFile));
  return JSON.parse(fs.readFileSync(st, 'utf8'));
}
assert.equal(runUpdater(path.join(FAKE, 'luna-send')).state, 'installed');
var refusing = path.join(tmp, 'luna-send-refusing');
fs.writeFileSync(refusing, '#!/bin/sh\necho \'{"returnValue":false,"errorText":"ipk verified failed"}\'\n', { mode: 493 });
var refused = runUpdater(refusing);
assert.equal(refused.state, 'failed'); assert.ok(/ipk verified failed/.test(refused.error), refused.error);
// setup.sh (#14, #15): ok only with root and the boot hook in place, else the reason. From a copy of the
// service whose hook does nothing, never the real one on a computer; without LIGHTKEEPER_UID, id's own answer.
var setupDir = path.join(tmp, 'setup-app', 'service'), hookDir = path.join(tmp, 'init.d');
fs.mkdirSync(path.dirname(setupDir)); fs.mkdirSync(setupDir); fs.mkdirSync(hookDir);
fs.writeFileSync(path.join(setupDir, 'setup.sh'), fs.readFileSync(path.join(__dirname, '..', 'app', 'service', 'setup.sh')));
fs.writeFileSync(path.join(setupDir, 'lightkeeper-init'), '#!/bin/sh\n');
fs.writeFileSync(path.join(setupDir, 'server.js'), '');
function runSetup(more) {
  return require('child_process').execFileSync('sh', [path.join(setupDir, 'setup.sh')], { stdio: ['ignore', 'pipe', 'ignore'],
    env: Object.assign({}, process.env, { LIGHTKEEPER_HOOKDIR: hookDir, LIGHTKEEPER_NODE: process.execPath, LIGHTKEEPER_DATA: path.join(tmp, 'setup-data') }, more) }).toString();
}
var noRoot = runSetup({});
assert.equal(noRoot, '{"ok":false,"error":"the Homebrew Channel is not running as root"}\n', 'run by this computer\'s user');
assert.ok(!fs.existsSync(path.join(hookDir, '60-lightkeeper')));
fs.chmodSync(hookDir, 365); // r-x: the link cannot go in
var noLink = runSetup({ LIGHTKEEPER_UID: '0' });
fs.chmodSync(hookDir, 493);
assert.equal(noLink, '{"ok":false,"error":"could not put the boot hook in place"}\n');
assert.equal(runSetup({ LIGHTKEEPER_UID: '0' }), '{"ok":true}\n', 'as before');
assert.equal(fs.readlinkSync(path.join(hookDir, '60-lightkeeper')), path.join(setupDir, 'lightkeeper-init'));
// The Home reads the Homebrew Channel's answer to it: the line it shows, or '' when the setup ran.
var homeScript = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8'), esiti = {};
// A window of another size than 1920 by 1080 (#27): the Home scaled to fit it, from the top left corner;
// at 1920 by 1080, or when the TV says nothing, no scale at all, as up to 1.1.2.
var scale = {};
require('vm').runInNewContext(homeScript.slice(homeScript.indexOf('function scalaFinestra('), homeScript.indexOf('\nfunction adattaFinestra(')), scale);
assert.equal(scale.scalaFinestra(1920, 1080), 1); assert.equal(scale.scalaFinestra(1921, 1080), 1); assert.equal(scale.scalaFinestra(0, 0), 1); assert.equal(scale.scalaFinestra(undefined, undefined), 1);
assert.equal(scale.scalaFinestra(3840, 2160), 2); assert.equal(scale.scalaFinestra(960, 540), 0.5); assert.equal(scale.scalaFinestra(1280, 720), 2 / 3);
assert.equal(scale.scalaFinestra(3840, 1080), 1, 'the smaller side decides');
var adattati = [], corpo = { style: {} };
require('vm').runInNewContext(homeScript.slice(homeScript.indexOf('function scalaFinestra('), homeScript.indexOf('\nadattaFinestra();')) + '\nadattaFinestra();',
  { window: { innerWidth: 3840, innerHeight: 2160 }, document: { body: corpo }, Math: Math });
assert.deepEqual([corpo.style.webkitTransform, corpo.style.transform, corpo.style.webkitTransformOrigin], ['scale(2)', 'scale(2)', '0 0']);
corpo = { style: {} };
require('vm').runInNewContext(homeScript.slice(homeScript.indexOf('function scalaFinestra('), homeScript.indexOf('\nadattaFinestra();')) + '\nadattaFinestra();',
  { window: { innerWidth: 1920, innerHeight: 1080 }, document: { body: corpo }, Math: Math });
assert.deepEqual([corpo.style.webkitTransform, corpo.style.transform], ['', '']);
require('vm').runInNewContext(homeScript.slice(homeScript.indexOf('function esitoSetup'), homeScript.indexOf('\nfunction controlla(')), esiti);
assert.equal(esiti.esitoSetup({ returnValue: true, stdoutString: '{"ok":true}\n' }), '');
assert.equal(esiti.esitoSetup({ returnValue: true, stdoutString: noRoot }), 'Setup failed: the Homebrew Channel is not running as root');
assert.equal(esiti.esitoSetup({ returnValue: false, errorText: new Array(201).join('x') }).length, 46 + 80, 'a long reason is cut to stay on the line');
assert.equal(esiti.esitoSetup({ returnValue: true, stdoutString: 'chmod: denied\n' + noLink }), 'Setup failed: could not put the boot hook in place');
assert.equal(esiti.esitoSetup({ returnValue: false, errorText: 'Command failed: sh x\nsh: x: not found' }), 'The Homebrew Channel would not run the setup: Command failed: sh x');
assert.equal(esiti.esitoSetup({ returnValue: false }), 'The Homebrew Channel would not run the setup');
[null, {}, { returnValue: true }, { returnValue: true, stdoutString: 'not json' }].forEach(function (r) { assert.equal(esiti.esitoSetup(r), '', JSON.stringify(r)); });
assert.ok(/function \(r\) \{\n    setupFallito = esitoSetup\(r\);\n    if \(setupFallito\) seleziona\(sel\);\n    leggi\(\);/.test(homeScript), 'setup() shows it');
assert.ok(/hint\.textContent = avviso \|\| /.test(homeScript), 'on the Home\'s line');

// The Home loads logos.js and then its own script into one global scope: a name
// declared in both overwrites the first (issue #2, the Home's weather icons were ICONE).
function globals(file) {
  var names = {}, re = /^(?:var|function) ([A-Za-z_$][\w$]*)/gm, m, text = fs.readFileSync(path.join(__dirname, '..', 'app', file), 'utf8');
  while ((m = re.exec(text))) names[m[1]] = true;
  return names;
}
var logosGlobals = globals('logos.js'), homeGlobals = globals('index.html');
assert.deepEqual(Object.keys(homeGlobals).filter(function (n) { return logosGlobals[n]; }), [], 'names declared by both logos.js and the Home');

// A TV without LG's key filters, as webOS 3 (issue #3): the key is reported as
// unsupported rather than "within a minute", and GlassHouse's map is left alone.
var noFilters = require('child_process').execFileSync(process.execPath, ['-e',
  'require(' + JSON.stringify(require.resolve('../app/service/server.js')) + ").applyKey('home', function (s) { console.log(s); })"],
  { env: Object.assign({}, process.env, { LIGHTKEEPER_KEY_FILTERS: path.join(tmp, 'no-key-filters') }) }).toString().trim();
assert.equal(noFilters, 'unsupported');

// The Home key read from the remote (webOS 2 and 3). Events as the kernel gives them: two times of a
// long each, then type, code and value; 16 bytes for a 32-bit reader, 24 for a 64-bit one.
function inputEvent(size, type, code, value) {
  var b = Buffer.alloc ? Buffer.alloc(size) : new Buffer(size);
  b.fill(0); b.writeUInt32LE(1730000000, 0); // a time, which is not read
  b.writeUInt16LE(type, size - 8); b.writeUInt16LE(code, size - 6); b.writeInt32LE(value, size - 4);
  return b;
}
var SYN = function (size) { return inputEvent(size, 0, 0, 0); };
[16, 24].forEach(function (size) {
  var press = Buffer.concat([inputEvent(size, 1, 773, 1), SYN(size)]), held = Buffer.concat([inputEvent(size, 1, 773, 2), SYN(size)]);
  var release = Buffer.concat([inputEvent(size, 1, 773, 0), SYN(size)]);
  assert.deepEqual(s.keyPresses(press, size).codes, [773], size + ': a press');
  assert.deepEqual(s.keyPresses(held, size).codes, [], size + ': a repeat while held');
  assert.deepEqual(s.keyPresses(release, size).codes, [], size + ': the release');
  assert.deepEqual(s.keyPresses(inputEvent(size, 2, 773, 1), size).codes, [], size + ': not a key (EV_REL)');
  var all = Buffer.concat([press, held, held, release, inputEvent(size, 1, 172, 1), inputEvent(size, 1, 103, 1)]);
  assert.deepEqual(s.keyPresses(all, size).codes, [773, 172, 103]);
  // An event in two pieces: the start is kept for the next read.
  var first = s.keyPresses(all.slice(0, size + 5), size);
  assert.deepEqual(first.codes, [773]); assert.equal(first.rest.length, 5);
  assert.deepEqual(s.keyPresses(Buffer.concat([first.rest, all.slice(size + 5)]), size).codes, [172, 103]);
});
assert.equal(s.keyPresses(inputEvent(16, 1, 773, 1), 24).codes.length, 0, '16 bytes read as 24 are not a whole event');
// The size by the reader's ELF class (1: 32-bit, 2: 64-bit), else by node's arch.
var elf = function (cls) { var b = Buffer.alloc ? Buffer.alloc(5) : new Buffer(5); b[0] = 0x7f; b.write('ELF', 1, 'ascii'); b[4] = cls; return b; };
assert.equal(s.eventSize(elf(1), 'arm64'), 16); assert.equal(s.eventSize(elf(2), 'arm'), 24);
assert.equal(s.eventSize(null, 'arm'), 16); assert.equal(s.eventSize(null, 'arm64'), 24); assert.equal(s.eventSize(null, 'ia32'), 16);
// /proc/bus/input/devices, in the kernel's format (made up, not from a TV): KEY in hex words, the
// highest first, unpadded, of 32 bits for a 32-bit reader and 64 for a 64-bit one.
function inputDevices(bits) {
  var key = bits === 32 ? '20 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1000 0 100000 0 0 0' : '20 0 0 0 0 0 0 0 0 0 100000000000 10000000000000 0';
  return ['I: Bus=0000 Vendor=0000 Product=0000 Version=0000', 'N: Name="gpio-keys"', 'H: Handlers=kbd event0',
    'B: EV=3', 'B: KEY=100000 0 0 0', '',
    'I: Bus=0019 Vendor=0000 Product=0001 Version=0001', 'N: Name="LGE RCU"', 'P: Phys=', 'H: Handlers=sysrq kbd event1 ',
    'B: PROP=0', 'B: EV=3', 'B: KEY=' + key, '',
    'I: Bus=0005 Vendor=0000 Product=0002 Version=0001', 'N: Name="LGE M-RCU motion"', 'H: Handlers=mouse0 event2', 'B: EV=5', 'B: REL=3', '',
    'I: Bus=0003 Vendor=046d Product=c31c Version=0110', 'N: Name="USB Mouse"', 'H: Handlers=mouse1', 'B: EV=17', ''].join('\n');
}
assert.deepEqual(s.homeDevices(inputDevices(32), 32), [{ event: 'event1', name: 'LGE RCU' }], 'by its keys: power only, motion and no handler are not');
assert.deepEqual(s.homeDevices(inputDevices(64), 64), [{ event: 'event1', name: 'LGE RCU' }]);
assert.deepEqual(s.homeDevices(inputDevices(64), 32), [{ event: 'event1', name: 'LGE RCU' }], 'words of the wrong width find no Home: by name, with keys');
assert.deepEqual(s.homeDevices(inputDevices(32).replace(/^B: KEY=.*$/gm, 'B: KEY=0'), 32), [{ event: 'event1', name: 'LGE RCU' }], 'no Home code anywhere: by name');
assert.deepEqual(s.homeDevices('', 32), []);
// On only where GlassHouse cannot take the key (no LG key filters) on webOS 2 and 3 with the key on Home;
// the test on any TV, whatever the key.
assert.equal(s.remoteWanted(false, false, 3, 'home'), 'open'); assert.equal(s.remoteWanted(false, false, 2, 'home'), 'open');
assert.equal(s.remoteWanted(false, false, 3, 'none'), '', 'the key on None');
assert.equal(s.remoteWanted(false, true, 3, 'home'), '', 'with LG key filters, GlassHouse has the key');
assert.equal(s.remoteWanted(false, false, 11, 'home'), '', 'webOS 11, not tried'); assert.equal(s.remoteWanted(false, false, 0, 'home'), '', 'webOS not known');
assert.equal(s.remoteWanted(true, true, 6, 'none'), 'test');

// At power on (the boot hook): over an input, LG's Home or nothing; over the app
// webOS puts back from before the TV went off; not over one that came up with it,
// except the Homebrew Channel (#22).
var HOOK_SCRIPT = path.join(__dirname, '..', 'app', 'service', 'lightkeeper-init');
[['com.webos.app.hdmi3', 'org.webosbrew.hbchannel', 'open'], ['', 'netflix', 'open'], ['com.webos.app.home', '', 'open'],
 ['org.webosbrew.hbchannel', '', 'open'], ['org.webosbrew.hbchannel', 'netflix', 'open'], ['org.webosbrew.hbchannel', 'org.webosbrew.hbchannel', 'open'],
 ['netflix', 'netflix', 'cover'], ['netflix', 'com.webos.app.hdmi3', 'stay'],
 ['netflix', '', 'stay'], ['io.github.chiotas.lightkeeper', 'io.github.chiotas.lightkeeper', 'self']].forEach(function (c) {
  var got = require('child_process').execFileSync('sh', [HOOK_SCRIPT, '--decide', c[0], c[1]]).toString().trim();
  assert.equal(got, c[2], c[0] + ' after ' + c[1]);
});

// The boot hook started within five minutes of the TV starting is a cold start, and
// its first "Active" opens Lightkeeper; later it is the installer or an update with the
// TV on, and nothing opens over what is being watched.
[['40.12', '1'], ['299.99', '1'], ['300.00', '0'], ['26460.33', '0'], ['', '0']].forEach(function (c) {
  assert.equal(require('child_process').execFileSync('sh', [HOOK_SCRIPT, '--off-at-start', c[0]]).toString().trim(), c[1], c[0]);
});

// What the boot hook opens is launched as --launch prints it, which the server's checks read below.
assert.ok(fs.readFileSync(HOOK_SCRIPT, 'utf8').indexOf('applicationManager/launch "$(lancio "$1")" >/dev/null') !== -1);

// An app's icon: the largest the TV lists, 192 px extraLargeIcon before the 130 px largeIcon.
var appDir = path.join(tmp, 'app-icons');
fs.mkdirSync(appDir);
['icon.png', 'largeIcon.png', 'extraLarge.png'].forEach(function (f) { fs.writeFileSync(path.join(appDir, f), 'x'); });
var oneApp = [{ id: 'some.app', folderPath: appDir, icon: 'icon.png', largeIcon: 'largeIcon.png', extraLargeIcon: 'extraLarge.png' }];
assert.equal(s.iconFile(oneApp, 'some.app'), path.join(appDir, 'extraLarge.png'));
fs.unlinkSync(path.join(appDir, 'extraLarge.png'));
assert.equal(s.iconFile(oneApp, 'some.app'), path.join(appDir, 'largeIcon.png'));
assert.equal(s.iconFile([{ id: 'other.app', folderPath: appDir, icon: 'icon.png' }], 'other.app'), path.join(appDir, 'icon.png'));

// Back from the last app without an LG Home app (webOS 3, issue #3), replaying the
// foreground apps a B7 reported: Plex, nothing, Live TV. An input or Live TV picked
// straight from an app, or Lightkeeper itself giving way, does not count.
function replay(apps) {
  return require('child_process').execFileSync('sh', [HOOK_SCRIPT, '--replay'], { input: apps.join('\n') + '\n' })
    .toString().trim().split('\n').filter(Boolean);
}
assert.deepEqual(replay(['io.github.chiotas.lightkeeper', 'cdp-30', '', 'com.webos.app.livetv', 'io.github.chiotas.lightkeeper']),
  ['open (cdp-30 -> nothing)', 'open ( -> com.webos.app.livetv)']);
assert.deepEqual(replay(['cdp-30', 'com.webos.app.hdmi1', 'netflix', 'com.webos.app.livetv', 'io.github.chiotas.lightkeeper', '']), []);
assert.deepEqual(replay(['com.webos.app.livetv', '', 'com.webos.app.livetv']), []);

// Back from the last app with LG's Home app (webOS 6), replaying life events as a
// C1 with webOS 6.5.3 sent them (25/10): Lightkeeper opens at the stop of the app in
// front, before sam launches LG's Home. Not when switching apps (the next app in
// front in the same millisecond, no stop), not for apps closed from Lightkeeper, not
// for LG's Home after Lightkeeper's Down arrow, not while the TV goes off.
function replayLife(lines, power) {
  // "<seconds> <event> <appId> [card]", sent as the JSON lines luna-send prints; "<seconds> front <appId>"
  // for what the TV has in front from then on, as getForegroundAppInfo would answer.
  var json = lines.map(function (l) {
    var w = l.split(' ');
    if (w[1] === 'front') return l;
    return w[0] + ' ' + JSON.stringify({ event: w[1], appId: w[2], reason: 'undefined',
      windowType: w[3] === 'card' ? '_WEBOS_WINDOW_TYPE_CARD' : '_WEBOS_WINDOW_TYPE_OVERLAY', returnValue: true, subscribed: true });
  });
  return require('child_process').execFileSync('sh', [HOOK_SCRIPT, '--replay-life'],
    { input: json.join('\n') + '\n', env: Object.assign({}, process.env, { POWER: power || 'Active' }) })
    .toString().trim().split('\n').filter(Boolean);
}
var LK = 'io.github.chiotas.lightkeeper', LGHOME = 'com.webos.app.home';
var backOut = ['50 foreground amazon card', '56 background amazon', '56 stop amazon'];
assert.deepEqual(replayLife(backOut.concat(['56 foreground ' + LK + ' card'])), ['open (stop amazon)']);
// LG's Home in front all the same, right after: covered again; later, it is the Down arrow.
assert.deepEqual(replayLife(backOut.concat(['56 foreground ' + LK + ' card', '57 front ' + LGHOME, '57 foreground ' + LGHOME + ' card'])),
  ['open (stop amazon)', 'open (foreground ' + LGHOME + ')']);
assert.deepEqual(replayLife(backOut.concat(['56 foreground ' + LK + ' card', '70 foreground ' + LGHOME + ' card'])), ['open (stop amazon)']);
// As 1.0.7 measured it, LG's Home before Lightkeeper: covered.
assert.deepEqual(replayLife(['50 foreground amazon card', '57 front ' + LGHOME, '57 foreground ' + LGHOME + ' card']), ['open (foreground ' + LGHOME + ')']);
// YouTube and PlxNative on the C1 (26/10): no stop, LG's Home launched first, in front 0.15 s later.
// Covered sooner, LG's Home took the screen back: Lightkeeper opens a second after it is in front.
var youtube = ['40 foreground youtube.leanback.v4 card', '40 front youtube.leanback.v4', '56 launch ' + LGHOME, '56 background youtube.leanback.v4'];
assert.deepEqual(replayLife(youtube.concat(['56 foreground ' + LGHOME + ' card', '58 foreground ' + LK + ' card'])), ['open (foreground ' + LGHOME + ')']);
assert.deepEqual(replayLife(youtube.concat(['56 front ' + LGHOME, '56 foreground ' + LGHOME + ' card'])), ['open (foreground ' + LGHOME + ')']);
assert.deepEqual(replayLife(['60 foreground com.beb.plxnative card', '60 front com.beb.plxnative', '69 launch ' + LGHOME,
  '69 background com.beb.plxnative', '69 foreground ' + LGHOME + ' card', '70 foreground ' + LK + ' card']), ['open (foreground ' + LGHOME + ')']);
// The browser, from the settings page: it stops, and LG's Home never comes.
assert.deepEqual(replayLife(['80 foreground com.webos.app.browser card', '83 stop com.webos.app.browser', '83 front ',
  '84 foreground ' + LK + ' card']), ['open (stop com.webos.app.browser)']);
// Down from Lightkeeper launches LG's Home on purpose; nor while the TV goes off.
assert.deepEqual(replayLife(['50 foreground ' + LK + ' card', '60 launch ' + LGHOME, '60 foreground ' + LGHOME + ' card']), []);
assert.deepEqual(replayLife(youtube.concat(['56 foreground ' + LGHOME + ' card']), 'Active Standby'), []);
// Switching apps, then the old one stopped; apps closed from Lightkeeper; Down from Lightkeeper.
assert.deepEqual(replayLife(['50 foreground amazon card', '55 background amazon', '55 foreground netflix card', '60 stop amazon']), []);
assert.deepEqual(replayLife(['50 foreground ' + LK + ' card', '52 stop netflix', '53 stop youtube.leanback.v4']), []);
assert.deepEqual(replayLife(['50 foreground ' + LK + ' card', '60 foreground ' + LGHOME + ' card']), []);
// Overlays do not count; an input stopping does not; nor an app stopping as the TV goes off.
assert.deepEqual(replayLife(['50 foreground amazon card', '51 foreground com.webos.app.voice', '52 stop com.webos.app.voice']), []);
assert.deepEqual(replayLife(['50 foreground com.webos.app.hdmi3 card', '52 stop com.webos.app.hdmi3']), []);
assert.deepEqual(replayLife(backOut, 'Active Standby'), []);
// An app that launches another and stops before it is in front (#23, AmazOff and the Homebrew Channel on a
// 55NANO796PC, 20/12): no Back. Back from the app it launched still is one; and a launch 10 s or more before is not counted.
var amazoff = ['50 foreground com.amazoff.patcher card', '62 launch amazon', '62 stop com.amazoff.patcher'];
assert.deepEqual(replayLife(amazoff.concat(['63 foreground amazon card'])), []);
assert.deepEqual(replayLife(amazoff.concat(['63 foreground amazon card', '90 background amazon', '90 stop amazon'])), ['open (stop amazon)']);
assert.deepEqual(replayLife(['50 foreground org.webosbrew.hbchannel card', '60 launch netflix', '61 stop org.webosbrew.hbchannel', '62 foreground netflix card']), []);
assert.deepEqual(replayLife(['50 foreground com.amazoff.patcher card', '51 launch amazon', '62 stop com.amazoff.patcher']), ['open (stop com.amazoff.patcher)']);
// As that TV's log has it (20/12): two apps launched, then the TV launches the app in front again by itself
// (autoReload), and only then it stops. That launch is not the one that counts.
var ricarica = ['50 foreground com.amazoff.patcher card', '62 launch amazon', '62 launch lovefilm', '62 launch com.amazoff.patcher', '62 stop com.amazoff.patcher'];
assert.deepEqual(replayLife(ricarica.concat(['64 foreground amazon card'])), []);
assert.deepEqual(replayLife(['50 foreground org.webosbrew.hbchannel card', '60 launch io.github.danzig666.ytnative',
  '60 launch org.webosbrew.hbchannel', '60 stop org.webosbrew.hbchannel', '62 foreground io.github.danzig666.ytnative card']), []);
// Back, from the app launched and from one the TV only launched again by itself, still opens Lightkeeper.
assert.deepEqual(replayLife(ricarica.concat(['64 foreground amazon card', '66 launch amazon', '66 stop amazon'])), ['open (stop amazon)']);
assert.deepEqual(replayLife(['50 foreground netflix card', '60 launch netflix', '60 stop netflix']), ['open (stop netflix)']);
// LG's Home in between: left alone when the app launched has taken its place, covered when it stays.
assert.deepEqual(replayLife(ricarica.concat(['63 front amazon', '63 foreground ' + LGHOME + ' card', '64 foreground amazon card'])), []);
assert.deepEqual(replayLife(ricarica.concat(['63 front ' + LGHOME, '63 foreground ' + LGHOME + ' card'])), ['open (foreground ' + LGHOME + ')']);
// LG's Home launched, or Lightkeeper, does not count as such a launch.
assert.deepEqual(replayLife(['50 foreground amazon card', '55 launch ' + LGHOME, '56 stop amazon']), ['open (stop amazon)']);
assert.deepEqual(replayLife(['50 foreground amazon card', '55 launch ' + LK, '56 stop amazon']), ['open (stop amazon)']);
assert.ok(!fs.existsSync(path.join(env.LIGHTKEEPER_TVWEB, 'remotekeys.json')));
// An entry left by 1.0.1 or 1.0.2 is taken out, GlassHouse's own keys stay.
fs.writeFileSync(path.join(env.LIGHTKEEPER_TVWEB, 'remotekeys.json'), JSON.stringify({ keys: { red: 'some.app' }, home: 'io.github.chiotas.lightkeeper' }));
require('child_process').execFileSync(process.execPath, ['-e',
  'require(' + JSON.stringify(require.resolve('../app/service/server.js')) + ").applyKey('home', function () {})"],
  { env: Object.assign({}, process.env, { LIGHTKEEPER_KEY_FILTERS: path.join(tmp, 'no-key-filters') }) });
var left = JSON.parse(fs.readFileSync(path.join(env.LIGHTKEEPER_TVWEB, 'remotekeys.json'), 'utf8'));
assert.equal(left.home, undefined); assert.deepEqual(left.keys, { red: 'some.app' });
fs.unlinkSync(path.join(env.LIGHTKEEPER_TVWEB, 'remotekeys.json'));
[80, 70000, 8091.5, '8091', null].forEach(function (v) { assert.equal(s.validate({ port: v }, keys), 'port'); });
assert.deepEqual(s.validate({ key: 'red' }, keys), { key: 'red' });
assert.equal(s.validate({ weather: { name: 'X', lat: 91, lon: 0 } }, keys), 'weather');
assert.equal(s.validate({ pin: '1234' }, keys), 'pin');
assert.equal(s.validate({ language: 'fr' }, keys), 'language');
assert.deepEqual(s.validate({ preset: 'night' }, keys), { preset: 'night' });
// Up to fifty tiles, and the names under logos and icons.
var many = [];
for (var n = 0; n < 51; n++) many.push({ id: 'app' + n, title: 'App ' + n });
assert.equal(s.validate({ tiles: many.slice(0, 50) }, keys).tiles.length, 50);
assert.equal(s.validate({ tiles: many }, keys), 'tiles');
assert.deepEqual(s.validate({ tileStyle: 'logo', labels: 'none' }, keys), { tileStyle: 'logo', labels: 'none' });
assert.deepEqual(s.validate({ labels: 'selected' }, keys), { labels: 'selected' });
assert.equal(s.validate({ labels: 'some' }, keys), 'labels');
// Two rows: off unless chosen, and the break is a single number, so never a third row.
assert.deepEqual([s.DEFAULTS.twoRows, s.DEFAULTS.rowBreak], [false, null]);
assert.deepEqual(s.validate({ twoRows: true, rowBreak: 3 }, keys), { twoRows: true, rowBreak: 3 });
assert.deepEqual(s.validate({ twoRows: false, rowBreak: null }, keys), { twoRows: false, rowBreak: null });
assert.equal(s.validate({ twoRows: 'yes' }, keys), 'twoRows');
[[2, 4], -1, 51, 2.5, '3'].forEach(function (v) { assert.equal(s.validate({ rowBreak: v }, keys), 'rowBreak', JSON.stringify(v)); });
assert.deepEqual(s.validate({ tileStyle: 'logo', tiles: [{ id: 'com.webos.app.hdmi3', title: 'PS5', device: 'ps5' }] }, keys),
  { tileStyle: 'logo', tiles: [{ id: 'com.webos.app.hdmi3', title: 'PS5', device: 'ps5' }] });
assert.equal(s.validate({ tiles: [{ id: 'netflix', title: 'Netflix', device: 'ps5' }] }, keys), 'tiles'); // apps have no device
assert.equal(s.validate({ tiles: [{ id: 'com.webos.app.hdmi1', title: 'X', device: 'toaster' }] }, keys), 'tiles');
assert.equal(s.validate({ preset: '../../etc/passwd' }, keys), 'preset');

// Two rows at most: the Home has two of them, the settings' preview too.
assert.equal(fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8').match(/<nav[ >]/g).length, 2);
assert.equal(fs.readFileSync(path.join(__dirname, '..', 'app', 'service', 'settings.html'), 'utf8').match(/<nav[ >]/g).length, 2);
// The preview's row sizes the gear only: a size for every SVG in it squeezed the logos drawn as SVG to 52 x 52.
var paginaImpostazioni = fs.readFileSync(path.join(__dirname, '..', 'app', 'service', 'settings.html'), 'utf8');
assert.ok(!/\.screen nav(\.icons)? svg \{/.test(paginaImpostazioni), 'a size for every SVG in the preview row');
assert.ok(/\.screen nav\.icons span\.gear svg \{ width: 52px; height: 52px;/.test(paginaImpostazioni));
// A row wider than the screen keeps each name on one line: tiles are flex items, which shrink.
assert.ok(/\nnav a \{[^}]*white-space: nowrap;/.test(fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8')));

// The device an HDMI label names (logos.js runs in the page; here only its pure part).
var vm = require('vm'), logos = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'logos.js'), 'utf8'), logos);
[['PS5 Console giochi', 'ps5'], ['PlayStation 4', 'ps4'], ['Xbox Series X', 'xboxseries'], ['XBOX ONE', 'xbox'],
 ['Nintendo Switch 2', 'switch2'], ['Nintendo Switch', 'switch'], ['Steam Deck', 'steamdeck'], ['Apple TV 4K', 'appletv'], ['Shield TV', 'shield'],
 ['Chromecast', 'chromecast'], ['Google TV', 'googletv'], ['Fire TV Stick', 'firetv'], ['Game console', 'console'], ['HDMI 2', 'hdmi'], ['', 'hdmi'],
 ['Nintendo Wii', 'wii'], ['Wii', 'wii'], ['Roku Ultra', 'roku'], ['Roku', 'roku']
].forEach(function (c) { assert.equal(logos.indovinaApparecchio(c[0]), c[1], c[0]); });
assert.equal(logos.logoDi({ id: 'netflix', title: 'Netflix' }, 'logo'), 'netflix');
assert.equal(logos.logoDi({ id: 'netflix', title: 'Netflix' }, 'icon'), ''); // the TV's own icon
assert.equal(logos.logoDi({ id: 'amazon', title: 'Prime Video' }, 'logo'), 'primevideo');
assert.equal(logos.logoDi({ id: 'it.rai.raiplay', title: 'RaiPlay' }, 'logo'), 'raiplay');
assert.equal(logos.logoDi({ id: 'some.app', title: 'Some App' }, 'logo'), ''); // no logo: the TV's icon
// Sky Q (#9): by an app's title, and picked for an HDMI input.
assert.equal(logos.logoDi({ id: 'some.app', title: 'Sky Q' }, 'logo'), 'skyq');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi2', title: 'HDMI 2', logo: 'skyq' }, 'icon'), 'skyq');
// Sky Stream (#10), the same way.
assert.equal(logos.logoDi({ id: 'some.app', title: 'Sky Stream' }, 'logo'), 'skystream');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi3', title: 'HDMI 3', logo: 'skystream' }, 'logo'), 'skystream');
assert.equal(logos.IMMAGINI_NOMI.skystream, 'Sky Stream');
// A logo uploaded: shown once the page knows it (cfg.myLogos), with names and logos alike but not names only.
assert.equal(logos.logoDi({ id: 'netflix', title: 'Netflix', logo: 'up-0123abcd' }, 'logo'), 'netflix');
logos.MIEI = { 'up-0123abcd': [480, 240] };
assert.equal(logos.logoDi({ id: 'netflix', title: 'Netflix', logo: 'up-0123abcd' }, 'logo'), 'up-0123abcd');
assert.equal(logos.logoDi({ id: 'netflix', title: 'Netflix', logo: 'up-0123abcd' }, 'text'), '');
logos.MIEI = {};
assert.equal(logos.logoDi({ id: 'com.webos.app.browser', title: 'Browser Web' }, 'logo'), 'browser');
assert.equal(logos.logoDi({ id: 'com.webos.app.livetv', title: 'Canali TV' }, 'text'), 'tv');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi3', title: 'PlayStation 5' }, 'icon'), 'playstation5');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi1', title: 'Box', device: 'firetv' }, 'logo'), 'firetv');
// Roku and Nintendo Wii, as asked on Reddit: as an input's device, and in the icon grid.
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi1', title: 'HDMI 1', device: 'roku' }, 'logo'), 'roku');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi2', title: 'Wii' }, 'logo'), 'wii');
assert.deepEqual([logos.SIMPLE_ICONS_NOMI.roku, logos.IMMAGINI_NOMI.wii], ['Roku', 'Wii']);
// Older consoles, as asked on Reddit. The first rule that matches wins, so each one must come before any
// other that takes its name too: PS2 and PS3 lead to neither the PS4 nor the PS5, nor those to them;
// Wii U not to the Wii, GameCube, N64, SNES and NES not to the Switch, Super Nintendo not to NES.
[['PS3', 'ps3'], ['PlayStation 3', 'ps3'], ['PS 2', 'ps2'], ['PlayStation2', 'ps2'], ['PS1', 'ps1'], ['PSone', 'ps1'],
 ['PlayStation 1', 'ps1'], ['PS5', 'ps5'], ['PlayStation 5', 'ps5'], ['PS4 Pro', 'ps4'], ['PlayStation 4', 'ps4'],
 ['PlayStation', 'console'], ['Apps 2', 'hdmi'], ['Xbox 360', 'xbox360'], ['XBOX360 S', 'xbox360'], ['Xbox Series S', 'xboxseries'],
 ['Wii U', 'wiiu'], ['WiiU', 'wiiu'], ['Wii', 'wii'], ['Nintendo GameCube', 'gamecube'], ['Game Cube', 'gamecube'],
 ['N64', 'n64'], ['Nintendo 64', 'n64'], ['SNES Mini', 'snes'], ['Super Nintendo', 'snes'], ['Super Famicom', 'snes'],
 ['NES', 'nes'], ['Famicom', 'nes'], ['Nintendo Entertainment System', 'nes'], ['Nintendo Switch', 'switch'],
 ['Dreamcast', 'dreamcast'], ['Sega Saturn', 'saturn'], ['Mega Drive', 'megadrive'], ['MegaDrive Mini', 'megadrive'],
 ['Sega Genesis', 'genesis'], ['Atari 2600+', 'atari']
].forEach(function (c) { assert.equal(logos.indovinaApparecchio(c[0]), c[1], c[0]); });
// Every device, by the name the settings give it, leads to itself, but the four that are not one brand.
logos.APPARECCHI.forEach(function (a) {
  if (['console', 'player', 'tv', 'hdmi'].indexOf(a.id) === -1) assert.equal(logos.indovinaApparecchio(a.nome), a.id, a.nome);
});
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi1', title: 'PS2' }, 'logo'), 'playstation2');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi2', title: 'HDMI 2', device: 'dreamcast' }, 'icon'), 'dreamcast');
assert.deepEqual([logos.SIMPLE_ICONS_NOMI.playstation2, logos.SIMPLE_ICONS_NOMI.playstation3, logos.IMMAGINI_NOMI.wiiu,
  logos.IMMAGINI_NOMI.dreamcast], ['PlayStation 2', 'PlayStation 3', 'Wii U', 'Dreamcast']);
['wiiu', 'gamecube', 'nintendo64', 'snes', 'nes', 'dreamcast', 'segasaturn', 'megadrive', 'genesis', 'xbox360']
  .forEach(function (n) { assert.ok(logos.IMMAGINI[n][1] >= 240, n + ' at least 240 pixels tall'); });
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi2', title: 'Xbox Series X' }, 'logo'), 'xbox');
// Every logo picture is in app/logos/ at the size the table gives; every Commons file listed has its
// picture; every title leads to a drawing; arte, by the title its app has, gets its logo (October 2026).
function pngSize(f) { var b = fs.readFileSync(f); return [b.readUInt32BE(16), b.readUInt32BE(20)]; }
Object.keys(logos.IMMAGINI).forEach(function (n) {
  assert.deepEqual(pngSize(path.join(__dirname, '..', 'app', 'logos', n + '.png')), logos.IMMAGINI[n], n);
});
// Every logo has the name the settings' icon grid shows under it.
Object.keys(logos.SIMPLE_ICONS).forEach(function (n) { assert.ok(logos.SIMPLE_ICONS_NOMI[n], 'a name for ' + n); });
Object.keys(logos.IMMAGINI).forEach(function (n) { assert.ok(logos.IMMAGINI_NOMI[n], 'a name for ' + n); });
assert.deepEqual([logos.IMMAGINI_NOMI.amazonalexa, logos.SIMPLE_ICONS_NOMI.applemusic, logos.IMMAGINI_NOMI.ardmediathek, logos.IMMAGINI_NOMI.betplus],
  ['Alexa', 'Apple Music', 'ARD Mediathek', 'BET+']);
fs.readFileSync(path.join(__dirname, '..', 'docs', 'art', 'logos-commons.tsv'), 'utf8').split('\n').forEach(function (l) {
  var n = l.split('\t')[0];
  if (n && n.charAt(0) !== '#' && n !== 'name') assert.ok(logos.IMMAGINI[n], 'a picture for ' + n);
});
Object.keys(logos.LOGHI_TITOLI).forEach(function (t) {
  var n = logos.LOGHI_TITOLI[t];
  assert.ok(logos.SIMPLE_ICONS[n] || logos.IMMAGINI[n] || logos.ICONE[n], t + ' leads to ' + n);
});
['arte', 'ARTE', 'arte.tv'].forEach(function (t) { assert.equal(logos.logoDi({ id: 'some.arte.app', title: t }, 'logo'), 'arte', t); });
assert.equal(logos.logoDi({ id: 'some.app', title: 'BBC iPlayer' }, 'logo'), '');
// A web page: the browser's icon with logos, none fetched otherwise; it opens in the browser, as the gear does.
['https://www.meteo.it', 'http://192.168.0.1:8080/x?a=1', 'https://[::1]/', 'javascript:alert(1)', 'https://', 'https://a b.com', 'https://x.com/"><b>']
  .forEach(function (u) { assert.equal(logos.indirizzoWeb(u), s.webUrl(u), 'page and server agree on ' + u); });
assert.equal(logos.logoDi({ id: 'web.k3x9', title: 'Netflix', url: 'https://a.it' }, 'logo'), 'browser');
// The picked one takes the automatic one's place with logos and app icons, not with names;
// a name that is not in the catalogue is ignored.
var amazoff = { id: 'com.amazoff.patcher', title: 'AmazOff' };
assert.equal(logos.logoDi(amazoff, 'logo'), '');
assert.equal(logos.logoDi({ id: amazoff.id, title: amazoff.title, logo: 'xbox' }, 'logo'), 'xbox');
assert.equal(logos.logoDi({ id: amazoff.id, title: amazoff.title, logo: 'xbox' }, 'icon'), 'xbox');
assert.equal(logos.logoDi({ id: amazoff.id, title: amazoff.title, logo: 'xbox' }, 'text'), '');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi3', title: 'PS5', device: 'ps5', logo: 'tv' }, 'logo'), 'tv');
assert.equal(logos.logoDi({ id: 'netflix', title: 'Netflix', logo: 'gone' }, 'logo'), 'netflix');
// Two rows off, or not set as before 1.0.10: one row, wherever the break is. On: the break, if both rows have tiles.
var otto = [1, 2, 3, 4, 5, 6, 7, 8].map(function (n) { return { id: 'app' + n, title: 'App ' + n }; });
[undefined, false].forEach(function (on) {
  [undefined, null, 0, 3, 8].forEach(function (k) { assert.equal(logos.inizioSeconda({ tiles: otto, twoRows: on, rowBreak: k }), 0); });
});
assert.equal(logos.inizioSeconda({ tiles: otto, twoRows: true, rowBreak: 3 }), 3);
[null, 0, 8, 9, 2.5, '3'].forEach(function (k) { assert.equal(logos.inizioSeconda({ tiles: otto, twoRows: true, rowBreak: k }), 0, String(k)); });
assert.equal(logos.inizioSeconda({ twoRows: true, rowBreak: 1 }), 0); // no tiles
// The Home without the tiles whose app is gone (#19): the same tile objects, and the lower row
// after the same tiles; one row when either row is left empty.
function visibili(gone, on, k) {
  var v = logos.tessereVisibili({ tiles: otto, appsGone: gone, twoRows: on, rowBreak: k });
  v.tiles.forEach(function (t) { assert.ok(otto.indexOf(t) !== -1); });
  return [v.tiles.map(function (t) { return t.id; }).join(' '), v.seconda];
}
assert.deepEqual(visibili(undefined, true, 3), ['app1 app2 app3 app4 app5 app6 app7 app8', 3]);
assert.deepEqual(visibili([], false, 3), ['app1 app2 app3 app4 app5 app6 app7 app8', 0]);
assert.deepEqual(visibili(['app2', 'app6'], false, 3), ['app1 app3 app4 app5 app7 app8', 0]);
assert.deepEqual(visibili(['app2', 'app6'], true, 3), ['app1 app3 app4 app5 app7 app8', 2]);
assert.deepEqual(visibili(['app1', 'app2', 'app3'], true, 3), ['app4 app5 app6 app7 app8', 0]);
assert.deepEqual(visibili(['app4', 'app5', 'app6', 'app7', 'app8'], true, 3), ['app1 app2 app3', 0]);
assert.deepEqual(visibili(['app9'], true, 3), ['app1 app2 app3 app4 app5 app6 app7 app8', 3]);

// The clock in the weather city's time. Off: the TV's own hours and minutes, whatever the offset.
// On: UTC plus the city's offset, so a TV with a wrong time zone and a right UTC shows the city's time.
var adesso = Date.UTC(2026, 9, 29, 18, 51), tv = new Date(adesso);
assert.deepEqual(JSON.parse(JSON.stringify(logos.orario(adesso, false, 7200))), { h: tv.getHours(), m: tv.getMinutes() });
assert.deepEqual(JSON.parse(JSON.stringify(logos.orario(adesso, true, 3600))), { h: 19, m: 51 });
assert.deepEqual(JSON.parse(JSON.stringify(logos.orario(adesso, true, -18000))), { h: 13, m: 51 });
assert.deepEqual(JSON.parse(JSON.stringify(logos.orario(adesso, true, null))), { h: tv.getHours(), m: tv.getMinutes() }); // no offset yet
// The offset: from the weather's answer; when the weather fails, the last one kept for the same city; else none.
var kept = { per: '45.08,9.3', sec: 3600 };
assert.equal(logos.offsetCitta({ utc_offset_seconds: 7200, timezone: 'Europe/Rome' }, kept, '45.08,9.3'), 7200);
assert.equal(logos.offsetCitta(null, kept, '45.08,9.3'), 3600);
assert.equal(logos.offsetCitta({ error: true, reason: 'down' }, kept, '45.08,9.3'), 3600);
assert.equal(logos.offsetCitta(null, kept, '51.5,-0.12'), null);
assert.equal(logos.offsetCitta(null, null, '45.08,9.3'), null);
// The Home and the settings' preview draw the clock through it, and keep the offset from each weather answer.
[path.join('app', 'index.html'), path.join('app', 'service', 'settings.html')].forEach(function (f) {
  var text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.ok(/orario\(Date\.now\(\), cfg\.cityTime === true && !!w, /.test(text), f);
  assert.ok(/offsetCitta\(j, zonaCitta, /.test(text), f);
});
// The clock: no class, so the Home's rule for it as it has always been, unless a style or size is chosen.
assert.equal(logos.classeOra({}), '');
assert.equal(logos.classeOra({ clockStyle: 'thin', clockSize: 'medium' }), '');
assert.equal(logos.classeOra({ clockStyle: 'digital', clockSize: 'large' }), 'st-digital sz-large');
// The clock's first digit lined up with the weather: by a fixed, measured amount per font and
// digit, in em so every size follows; thin, the default, keeps its place.
assert.equal(logos.rientroOra('thin', '10:41'), '');
assert.equal(logos.rientroOra(undefined, '10:41'), '');
assert.equal(logos.rientroOra('digital', '10:41'), '-0.655em');
assert.equal(logos.rientroOra('digital', '1:41PM'), '-0.655em');
assert.equal(logos.rientroOra('digital', '8:41'), '-0.099em');
['bold', 'classic', 'mono', 'rounded', 'digital'].forEach(function (st) {
  var r = logos.RIENTRO_ORA[st];
  assert.equal(r.length, 10, st);
  r.forEach(function (v) { assert.ok(v >= 0 && v < 1, st + ' ' + v); });
});
assert.ok(!logos.RIENTRO_ORA.thin);
var homeHtml = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
assert.ok(/allineaOra\(ora, meteoEl, cfg\)/.test(homeHtml), 'the Home lines the clock up');
// The Home's background: the app's own beside the page; a picture uploaded first as the server's copy
// beside the page, there at power on before the server is up, and from the server while it is not there.
var fondi = { document: { body: { style: {} } }, server: function () { return 'http://127.0.0.1:8090'; }, setTimeout: function () {} };
var chieste = [], copie = {};
fondi.Image = function () {
  var img = this;
  Object.defineProperty(img, 'src', { set: function (u) { chieste.push(u); (/^own\//.test(u) && !copie[u] ? img.onerror : img.onload)(); } });
};
vm.runInNewContext(homeHtml.slice(homeHtml.indexOf('// The small copy of a background'), homeHtml.indexOf('\nfunction disegna(')), fondi);
// The small copy of each background (#24): the app's own beside the page, an uploaded one from the server.
assert.equal(fondi.miniatura('backgrounds/night.jpg'), 'backgrounds/thumbs/night.jpg');
assert.equal(fondi.miniatura('own/my-0123abcd.jpg'), 'http://127.0.0.1:8090/mine/my-0123abcd-thumb.jpg');
assert.equal(fondi.miniatura('http://127.0.0.1:8090/mine/my-0123abcd.jpg?s=7'), 'http://127.0.0.1:8090/mine/my-0123abcd-thumb.jpg');
assert.equal(fondi.miniatura('http://127.0.0.1:8090/background.jpg?rev=4&s=7'), '');
// On webOS 2 and 3 alone, the small copy of the last picture at once (#24); nothing with no config kept.
(function () {
  var W = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/', style = fondi.document.body.style, was = style.backgroundImage;
  function primo(ua, c) { style.backgroundImage = ''; fondi.anticipa(W + ua, c); return style.backgroundImage; }
  var c = { randomBackground: true, backgroundNow: 'my-0123abcd', preset: 'night' }, small = 'url(http://127.0.0.1:8090/mine/my-0123abcd-thumb.jpg)';
  assert.equal(primo('537.36 (KHTML, like Gecko) Chrome/38.0.2125.122 Safari/537.36 WebAppManager', c), small, 'webOS 3');
  assert.equal(primo('538.2 (KHTML, like Gecko) Large Screen WebAppManager Safari/538.2', c), small, 'webOS 2');
  ['53.0.2785.34', '68.0.3440.106', '79.0.3945.79', '120.0.6099.270'].forEach(function (v) { assert.equal(primo('537.36 (KHTML, like Gecko) Chrome/' + v + ' Safari/537.36', c), '', v); });
  assert.equal(primo('537.36 (KHTML, like Gecko) Chrome/38.0.2125.122 Safari/537.36', null), '', 'first start');
  assert.ok(/\nanticipa\(navigator\.userAgent, cached\(\)\);\ndisegna\(\);/.test(homeHtml), 'before the Home is drawn');
  style.backgroundImage = was;
})();
// With nothing on screen and a picture slower than 300 ms, its small copy first, then the picture;
// a picture in time, or one coming over another already on screen, never shows a small copy.
(function () {
  var timers = [], imgs = [], ctx = { document: { body: { style: {} } }, server: fondi.server,
    setTimeout: function (f, ms) { timers.push([f, ms]); }, Image: function () { imgs.push(this); } };
  vm.runInNewContext(homeHtml.slice(homeHtml.indexOf('// The small copy of a background'), homeHtml.indexOf('\n/*\n * Where the background is')), ctx);
  var style = ctx.document.body.style;
  ctx.sfondo('own/my-0123abcd.jpg');
  assert.equal(timers.length, 1); assert.equal(timers[0][1], 300);
  timers[0][0](); imgs[1].onload();
  assert.equal(style.backgroundImage, 'url(http://127.0.0.1:8090/mine/my-0123abcd-thumb.jpg)', 'small copy first');
  imgs[0].onload();
  assert.equal(style.backgroundImage, 'url(own/my-0123abcd.jpg)', 'then the picture');
  ctx.sfondo('backgrounds/night.jpg');
  assert.equal(timers.length, 1, 'over a picture on screen, no small copy');
  ctx.sfondoMesso = ''; timers = []; style.backgroundImage = '';
  ctx.sfondo('backgrounds/dawn.jpg'); imgs[imgs.length - 1].onload(); timers[0][0]();
  assert.equal(imgs.length, 4, 'in time: the small copy not even asked'); assert.equal(style.backgroundImage, 'url(backgrounds/dawn.jpg)');
})();
function fondo(c) { return JSON.parse(JSON.stringify(fondi.fondo(c))); }
assert.deepEqual(fondo({ preset: 'night', background: { custom: false, rev: 2 } }), ['backgrounds/night.jpg']);
assert.deepEqual(fondo({ preset: 'night', background: { custom: true, id: 'my-0123abcd', rev: 4 }, started: 7 }),
  ['own/my-0123abcd.jpg', 'http://127.0.0.1:8090/background.jpg?rev=4&s=7']);
assert.deepEqual(fondo({ background: { custom: true, rev: 3 } }), ['http://127.0.0.1:8090/background.jpg?rev=3&s=0']); // no id: up to 1.0.7
assert.deepEqual(fondo({ backgroundNow: 'my-89abcdef', background: { custom: true, id: 'my-0123abcd', rev: 4 }, started: 7 }),
  ['own/my-89abcdef.jpg', 'http://127.0.0.1:8090/mine/my-89abcdef.jpg?s=7']);
assert.deepEqual(fondo({ backgroundNow: 'dawn', background: { custom: true, id: 'my-0123abcd', rev: 4 } }), ['backgrounds/dawn.jpg']);
var dove = fondo({ background: { custom: true, id: 'my-0123abcd', rev: 4 }, started: 7 });
fondi.sfondo(dove[0], dove[1]); // no copy yet, as just after an update: the server's picture
assert.deepEqual(chieste, dove); assert.equal(fondi.document.body.style.backgroundImage, 'url(' + dove[1] + ')');
chieste = [];
fondi.sfondo(dove[0], dove[1]); // the next change: the copy looked for again, the server's not asked twice
assert.deepEqual(chieste, [dove[0]]); assert.equal(fondi.document.body.style.backgroundImage, 'url(' + dove[1] + ')');
copie[dove[0]] = true;
fondi.sfondo(dove[0], dove[1]); // the copy made: shown from then on, also at power on
assert.equal(fondi.document.body.style.backgroundImage, 'url(own/my-0123abcd.jpg)');
// The Home reading its config: any change draws it all again, as up to 1.1.1, the picture with it. With the
// background changed every few minutes, only another picture puts it on alone, before the caller hears,
// as webOSRelaunch waits for it, and the tile selected stays (#24).
var lette = { porta: 8090, shown: '', cfg: {}, letto: false, server: function () { return ''; }, localStorage: { setItem: function () {} },
  tieni: function (k, v) { lette.tenuta = v; }, chiediAperte: function () {}, fondo: function (c) { return ['backgrounds/' + c.backgroundNow + '.jpg']; } };
var risposta = '', fatti = [];
lette.XMLHttpRequest = function () { var x = this; x.open = function () {}; x.send = function () { x.responseText = risposta; x.onload(); }; };
lette.disegna = function () { fatti.push('disegna'); };
lette.sfondo = function (u) { fatti.push(u); };
vm.runInNewContext(homeHtml.slice(homeHtml.indexOf('// The config as JSON with the background'), homeHtml.indexOf('\n/*\n * When the server does not answer')), lette);
function leggiCon(c) { fatti = []; risposta = JSON.stringify(c); lette.leggi(function () { fatti.push('cb'); }); return fatti; }
var spento = { version: '9', veil: 80, randomBackground: true, backgroundEvery: 0, backgroundNow: 'night' };
assert.deepEqual(leggiCon(spento), ['disegna', 'cb']);
assert.deepEqual(leggiCon(spento), ['cb']);
spento.backgroundNow = 'dawn';
assert.deepEqual(leggiCon(spento), ['disegna', 'cb'], 'off: as up to 1.1.1');
var acceso = { version: '9', veil: 80, randomBackground: true, backgroundEvery: 5, backgroundNow: 'dawn' };
assert.deepEqual(leggiCon(acceso), ['disegna', 'cb'], 'turned on');
acceso.backgroundNow = 'storm';
assert.deepEqual(leggiCon(acceso), ['backgrounds/storm.jpg', 'cb'], 'only the picture');
assert.equal(lette.cfg.backgroundNow, 'storm'); assert.equal(lette.shown, JSON.stringify(acceso)); assert.equal(lette.tenuta, lette.shown, 'kept for power on');
assert.deepEqual(leggiCon(acceso), ['cb']);
acceso.backgroundNow = 'night'; acceso.veil = 60;
assert.deepEqual(leggiCon(acceso), ['disegna', 'cb'], 'with something else');
// Transparency: the clock, the weather with Home Assistant's line, the tiles and the selected tile, in percent.
// The standard values are 1.1.1's, so a Home never touched looks as it did.
assert.deepEqual([s.DEFAULTS.clockOpacity, s.DEFAULTS.weatherOpacity, s.DEFAULTS.tilesOpacity, s.DEFAULTS.selectedOpacity], [100, 90, 72, 100]);
['clockOpacity', 'weatherOpacity', 'tilesOpacity', 'selectedOpacity'].forEach(function (k) {
  var min = /^(clock|weather)/.test(k) ? 0 : 10, c;
  [min, 72, 100, 55.4].forEach(function (v) { c = {}; c[k] = v; var o = {}; o[k] = Math.round(v); assert.deepEqual(s.validate(c, keys), o, k + ' ' + v); });
  [min - 1, -5, 101, 0 / 0, 1 / 0, '50', null, true, [50]].forEach(function (v) { c = {}; c[k] = v; assert.equal(s.validate(c, keys), k, k + ' ' + JSON.stringify(v)); });
});
assert.deepEqual(s.validate({ clockOpacity: 0, weatherOpacity: 0 }, keys), { clockOpacity: 0, weatherOpacity: 0 }, 'a frame without clock or weather');
assert.equal(s.validate({ tilesOpacity: 0 }, keys), 'tilesOpacity'); assert.equal(s.validate({ selectedOpacity: 0 }, keys), 'selectedOpacity');
assert.equal(s.validate({ tilesOpacity: 9.9 }, keys), 'tilesOpacity'); assert.equal(s.validate({ selectedOpacity: 5 }, keys), 'selectedOpacity');
// The Home: its own rules as in 1.1.1, and after them the ones disegna() writes from the config.
['#meteo { margin-top: 18px; height: 40px; font-size: 34px; font-weight: 300; opacity: .9; display: flex; align-items: center; }',
  'nav a { position: relative; margin-right: 72px; font-size: 44px; font-weight: 400; font-weight: 380; letter-spacing: .01em; opacity: .72; cursor: pointer; transition: opacity .2s; white-space: nowrap; will-change: opacity; }',
  'nav a.sel { opacity: 1; font-weight: 500; font-weight: 450; }',
  '#casa { margin-top: 14px; font-size: 34px; font-weight: 300; opacity: .9; }',
  'nav:not(.icons) a[data-spenta] i { opacity: .55; }', '#hint.on { opacity: .8; }'].forEach(function (r) {
  assert.ok(homeHtml.indexOf('\n' + r + '\n') !== -1, r);
});
assert.ok(!/\n#ora[^{]*\{[^}]*opacity/.test(homeHtml), 'the clock has no opacity of the page\'s: 1');
function opacita(c) {
  var o = {}, re = /([^{}]+)\{opacity:([^;}]+)\}/g, m, css = fondi.trasparenze(c);
  while ((m = re.exec(css))) o[m[1]] = +m[2];
  assert.equal(Object.keys(o).join(' | '), '#ora | #meteo,#casa | nav a | nav a.sel', css);
  return o;
}
var come111 = { '#ora': 1, '#meteo,#casa': 0.9, 'nav a': 0.72, 'nav a.sel': 1 };
assert.deepEqual(opacita(s.DEFAULTS), come111, 'the standard values');
// A config kept by 1.1.1, or a server that does not send them: the page's, never NaN or 0.
assert.deepEqual(opacita({}), come111);
assert.deepEqual(opacita({ version: '1.1.1', tiles: [], veil: 80, clock: '24', tileStyle: 'icon', weather: null }), come111);
assert.deepEqual(opacita({ clockOpacity: null, weatherOpacity: '40', tilesOpacity: undefined }), come111);
assert.deepEqual(opacita({ clockOpacity: 50, weatherOpacity: 40, tilesOpacity: 10, selectedOpacity: 80 }), { '#ora': 0.5, '#meteo,#casa': 0.4, 'nav a': 0.1, 'nav a.sel': 0.8 });
assert.deepEqual(opacita({ clockOpacity: 0, weatherOpacity: 0 }), { '#ora': 0, '#meteo,#casa': 0, 'nav a': 0.72, 'nav a.sel': 1 }, '0 is a value, not a missing one');
// Written by disegna() alone, into a style after the page's own; leggi() and seleziona() know nothing of it.
assert.ok(homeHtml.indexOf('</style>\n<!-- The opacities set in the settings, written by disegna() over the ones above. -->\n<style id="trasparenze"></style>\n</head>') !== -1);
assert.equal(homeHtml.split('trasparenze(').length, 3, 'defined once, called once');
assert.ok(/\nfunction disegna\(\) \{\n[^\n]+\n  document\.getElementById\('trasparenze'\)\.textContent = trasparenze\(cfg\);\n/.test(homeHtml), 'first in disegna()');
// The settings: a part closed until opened, four sliders in steps of 5, and one button back to the standard values.
var chiuso = paginaImpostazioni.slice(paginaImpostazioni.indexOf('<details>'), paginaImpostazioni.indexOf('</details>'));
assert.equal(paginaImpostazioni.split('<details').length, 2); assert.ok(!/<details[^>]*open/.test(paginaImpostazioni), 'closed');
assert.ok(/^<details>\s*<summary data-t="opacity">Transparency<\/summary>/.test(chiuso));
[['op-clock', 0, 'Clock', 5], ['op-weather', 0, 'Weather', 5], ['op-tiles', 10, 'Tiles not selected', 1], ['op-selected', 10, 'Selected tile', 5]].forEach(function (c) {
  assert.ok(new RegExp('<label for="' + c[0] + '" data-t="\\w+">' + c[2] + '</label>\\s*<input type="range" id="' + c[0] + '" min="' + c[1] + '" max="100" step="' + c[3] + '">').test(chiuso), c[0]); // tiles by 1, to hold the standard 72
});
assert.ok(/<button class="btn" type="button" id="op-reset" data-t="opReset">Back to the standard values<\/button>/.test(chiuso));
var cursori = {}, salvati = [], viste = [], pag = { cfg: { clockOpacity: 100, weatherOpacity: 90, tilesOpacity: 72, selectedOpacity: 100 },
  $: function (id) { return cursori[id] || (cursori[id] = {}); }, preview: function () { viste.push(JSON.stringify(pag.cfg)); },
  save: function (c, done) { salvati.push(c); Object.keys(c).forEach(function (k) { pag.cfg[k] = c[k]; }); if (done) done(true); } };
vm.runInNewContext(paginaImpostazioni.slice(paginaImpostazioni.indexOf('  var OPACITY = {'), paginaImpostazioni.indexOf('\n\n  /* ---------- weather ---------- */')), pag);
pag.renderOpacity();
assert.deepEqual([cursori['op-clock'].value, cursori['op-weather'].value, cursori['op-tiles'].value, cursori['op-selected'].value], [100, 90, 72, 100]);
// While a slider moves the preview follows and nothing is saved; let go, that value alone is saved.
cursori['op-tiles'].value = '10'; cursori['op-tiles'].oninput();
assert.deepEqual(salvati, []); assert.deepEqual(viste, ['{"clockOpacity":100,"weatherOpacity":90,"tilesOpacity":10,"selectedOpacity":100}']);
cursori['op-tiles'].onchange(); assert.deepEqual(JSON.parse(JSON.stringify(salvati)), [{ tilesOpacity: 10 }]);
[['op-clock', '50', { clockOpacity: 50 }], ['op-weather', '40', { weatherOpacity: 40 }], ['op-selected', '80', { selectedOpacity: 80 }]].forEach(function (c) {
  cursori[c[0]].value = c[1]; cursori[c[0]].oninput(); cursori[c[0]].onchange();
  assert.deepEqual(JSON.parse(JSON.stringify(salvati[salvati.length - 1])), c[2]);
});
// The button: the four standard values in one save, whatever the sliders show, and the sliders follow.
salvati = []; cursori['op-reset'].onclick();
assert.deepEqual(JSON.parse(JSON.stringify(salvati)), [{ clockOpacity: 100, weatherOpacity: 90, tilesOpacity: 72, selectedOpacity: 100 }]);
assert.deepEqual([cursori['op-clock'].value, cursori['op-weather'].value, cursori['op-tiles'].value, cursori['op-selected'].value], [100, 90, 72, 100]);
// The preview takes them from the config, for the clock, the weather, Home Assistant's line, each tile and the gear.
['$(\'p-ora\').style.opacity = cfg.clockOpacity / 100;', '$(\'p-meteo\').style.opacity = cfg.weatherOpacity / 100;', 'el.style.opacity = cfg.weatherOpacity / 100;',
  's.style.opacity = (i === 0 ? cfg.selectedOpacity : cfg.tilesOpacity) / 100;', 'g.style.opacity = (visibili.tiles.length ? cfg.tilesOpacity : cfg.selectedOpacity) / 100;'].forEach(function (r) {
  assert.ok(paginaImpostazioni.indexOf(r) !== -1, r);
});
// Icons that hide after a while with nothing pressed: off as up to 1.1.5, one of five times, in seconds.
assert.equal(s.DEFAULTS.hideTilesAfter, 0);
[0, 10, 30, 60, 300].forEach(function (v) { assert.deepEqual(s.validate({ hideTilesAfter: v }, keys), { hideTilesAfter: v }); });
[5, 120, -10, 10.5, '10', '', null, true, [10]].forEach(function (v) { assert.equal(s.validate({ hideTilesAfter: v }, keys), 'hideTilesAfter', JSON.stringify(v)); });
assert.deepEqual((/name="hideTilesAfter" value="\d+"[\s\S]*?<\/div>/.exec(paginaImpostazioni) || [''])[0].match(/value="\d+"/g), ['value="0"', 'value="10"', 'value="30"', 'value="60"', 'value="300"']);
assert.ok(/<input type="checkbox" class="switch" id="keep"/.test(paginaImpostazioni));
assert.ok(paginaImpostazioni.indexOf("$('keep').checked = !!cfg.keepInMemory;") !== -1);
assert.ok(paginaImpostazioni.indexOf("$('keep').onchange = function () { save({ keepInMemory: this.checked }); };") !== -1);
assert.ok(paginaImpostazioni.indexOf("radios('hideTilesAfter', String(cfg.hideTilesAfter || 0), function (v) { save({ hideTilesAfter: +v }); });") !== -1);
// The Home, with its own code for the keys, the pointer and the timer.
function casa(cfg) {
  var h = { cfg: cfg, timers: [], fatti: [], classi: {}, su: {}, pannello: { hidden: true }, puntatore: false, rotella: 0, setupFallito: '',
    APP_VERSION: '9', LG_HOME: 'lg', EXEC: 'exec', sel: 1, seconda: 0, sistema: { platformBack: function () { h.fatti.push('back'); } },
    Date: { now: function () { return h.ora; } }, ora: 1e6 };
  h.setTimeout = function (f, ms) { h.timers.push({ f: f, ms: ms }); return h.timers.length; };
  h.clearTimeout = function (n) { if (n) h.timers[n - 1] = null; };
  h.document = { hidden: false, body: { classList: { add: function (c) { h.classi[c] = true; }, remove: function (c) { delete h.classi[c]; } } },
    addEventListener: function (t, f, primo) { (h.su[t] = h.su[t] || [])[primo ? 'unshift' : 'push'](f); } };
  ['seleziona', 'lancia', 'scorri', 'apri', 'luna', 'tastoPannello', 'conPuntatore'].forEach(function (n) { h[n] = function (v) { h.fatti.push(n + ' ' + (v && v.keyCode || v)); }; });
  function pezzo(da, a) { var i = homeHtml.indexOf(da); assert.ok(i !== -1, da); return homeHtml.slice(i, homeHtml.indexOf(a, i)); }
  vm.runInNewContext(pezzo('/*\n * Icons that hide', '\n// The tile in the other row') + pezzo("document.addEventListener('cursorStateChange'", '\n// The weather icons'), h);
  // What the Home does with an event, by name; "stop" when it goes no further.
  h.manda = function (t, e) {
    var via = false; e = e || {}; h.fatti = [];
    e.preventDefault = function () {}; e.stopPropagation = function () { via = true; };
    (h.su[t] || []).forEach(function (f) { if (!via) f(e); });
    return h.fatti.concat(via ? 'stop' : []);
  };
  h.tasto = function (k, repeat) { return h.manda('keydown', { keyCode: k, repeat: !!repeat }); };
  h.attesa = function () { return h.timers.filter(Boolean).map(function (t) { return t.ms; }); };
  h.passa = function () { var t = h.timers.filter(Boolean); assert.equal(t.length, 1, 'one timer'); h.timers = []; t[0].f(); return !!h.classi.riposo; };
  return h;
}
// Off, or with a config kept by 1.1.5: no timer, whatever happens, and every key and click as before.
[{ version: '9', hideTilesAfter: 0 }, { version: '9' }].forEach(function (c) {
  var h = casa(c);
  h.sveglia();
  assert.deepEqual([h.tasto(37), h.tasto(39), h.tasto(13), h.tasto(13, true), h.tasto(40), h.tasto(461)],
    [['conPuntatore false', 'seleziona 0'], ['conPuntatore false', 'seleziona 2'], ['lancia 1'], ['lancia 1'], ['conPuntatore false', 'apri lg'], ['back']]);
  assert.deepEqual(h.manda('click'), []); assert.deepEqual(h.manda('mouseover', { clientX: 5, clientY: 5 }), []);
  assert.deepEqual([h.manda('mousemove', { clientX: 5, clientY: 5 }), h.manda('mousemove', { clientX: 5, clientY: 5 })], [['conPuntatore true'], ['conPuntatore true']]);
  assert.deepEqual(h.manda('wheel', { deltaY: 1 }), ['scorri 1']);
  h.manda('visibilitychange');
  assert.deepEqual(h.timers, []); assert.deepEqual(h.classi, {});
});
(function () {
  var h = casa({ version: '9', hideTilesAfter: 10 });
  h.sveglia();
  assert.deepEqual(h.attesa(), [10000]);
  assert.deepEqual(h.tasto(39), ['conPuntatore false', 'seleziona 2'], 'shown: as always');
  assert.deepEqual(h.attesa(), [10000], 'the time starts again, one timer');
  // Hidden, every key only brings them back, held down too; the next press acts.
  [13, 37, 38, 39, 40, 461].forEach(function (k) {
    var arrow = k >= 37 && k <= 40 ? ['conPuntatore false'] : [];
    assert.ok(h.passa(), 'hidden');
    assert.deepEqual(h.tasto(k), arrow, 'only back: ' + k); assert.ok(!h.classi.riposo);
    assert.deepEqual(h.tasto(k, true), arrow, 'held: ' + k); assert.deepEqual(h.tasto(k, true), arrow, 'held: ' + k);
    assert.deepEqual(h.attesa(), [10000]);
    if (k !== 38) assert.ok(h.tasto(k).length > arrow.length, 'pressed again: ' + k);
  });
  // An engine without e.repeat: held until the key is let go.
  h.passa(); h.manda('keydown', { keyCode: 13 });
  assert.deepEqual(h.manda('keydown', { keyCode: 13 }), []);
  h.manda('keyup', { keyCode: 13 });
  assert.deepEqual(h.manda('keydown', { keyCode: 13 }), ['lancia 1']);
  // webOS 1's pointer notices are no keys: nothing comes back, no time starts again.
  h.passa();
  assert.deepEqual([h.tasto(1536), h.tasto(1537)], [['conPuntatore true'], ['conPuntatore false']]); assert.ok(h.classi.riposo); assert.deepEqual(h.timers, []);
  // A click where the pointer already was only brings them back; the next goes to the tile.
  assert.deepEqual(h.manda('click'), ['stop']); assert.ok(!h.classi.riposo); assert.deepEqual(h.manda('click'), []);
  // The pointer: a movement brings them back, an event at the same place, or the first one, does not.
  h.passa();
  h.manda('mousemove', { clientX: 5, clientY: 5 }); assert.ok(h.classi.riposo, 'the first');
  assert.deepEqual(h.manda('mousemove', { clientX: 5, clientY: 5 }), []); assert.ok(h.classi.riposo, 'same place');
  h.manda('mousemove', { clientX: 6, clientY: 5 }); assert.ok(!h.classi.riposo, 'moved'); assert.deepEqual(h.attesa(), [10000]);
  // Brought back by a key with the pointer resting on a tile: Chromium says it came over that tile, and the
  // tile selected stays; from another place, or once it has moved, it is a movement as always.
  h.passa(); h.tasto(13);
  assert.deepEqual(h.manda('mouseover', { clientX: 6, clientY: 5 }), ['stop']); assert.deepEqual(h.manda('mouseover', { clientX: 7, clientY: 5 }), []);
  h.manda('mousemove', { clientX: 7, clientY: 5 }); assert.deepEqual(h.manda('mouseover', { clientX: 6, clientY: 5 }), []);
  // The wheel, hidden, does not slide the row.
  h.passa(); h.ora += 1000;
  assert.deepEqual(h.manda('wheel', { deltaY: 1 }), []); assert.ok(!h.classi.riposo);
  h.ora += 1000; assert.deepEqual(h.manda('wheel', { deltaY: 1 }), ['scorri 1']);
  // Back on screen; and never hidden off screen, where no time starts again.
  h.passa(); h.manda('visibilitychange'); assert.ok(!h.classi.riposo);
  h.document.hidden = true; assert.ok(!h.passa()); assert.deepEqual(h.timers, []);
  h.document.hidden = false; h.manda('visibilitychange'); assert.deepEqual(h.attesa(), [10000]);
  // Not over the open apps, nor with the line of a setup that failed: the time starts again.
  h.pannello.hidden = false; assert.ok(!h.passa()); assert.deepEqual(h.attesa(), [10000]);
  assert.deepEqual(h.tasto(13), ['tastoPannello 13']); h.pannello.hidden = true;
  h.setupFallito = 'Setup failed'; assert.ok(h.passa(), 'the line shows no more: a server of this version');
  h.sveglia(); h.cfg.version = '8'; assert.ok(!h.passa()); assert.deepEqual(h.attesa(), [10000]);
  h.cfg.version = '9'; h.passa();
  // Turned off while they are hidden.
  h.cfg.hideTilesAfter = 0; h.sveglia(); assert.ok(!h.classi.riposo); assert.deepEqual(h.attesa(), []);
})();
// What hides, in one rule, with the selected name that the names' own rule would keep; started again by a new
// drawing, the Home key and a setup that fails, not by the slideshow, which does not draw.
assert.ok(homeHtml.indexOf('\nbody.riposo nav, body.riposo nav.icons a.sel i, body.riposo .freccia, body.riposo #hint { visibility: hidden; }\n') !== -1);
assert.ok(/\n  chiediCasa\(\);\n  sveglia\(\);\n\}/.test(homeHtml), 'last in disegna()');
assert.ok(/addEventListener\('webOSRelaunch', function \(\) \{\n  sveglia\(\);/.test(homeHtml));
assert.ok(/\n    if \(setupFallito\) sveglia\(\);/.test(homeHtml));
// The video background: off as up to 1.1.7, on only with a video there, which only its upload writes.
assert.equal(s.DEFAULTS.videoBackground, false); assert.equal(s.DEFAULTS.video, null);
assert.deepEqual(s.validate({ videoBackground: false }, keys), { videoBackground: false });
[true, 'true', 1].forEach(function (v) { assert.equal(s.validate({ videoBackground: v }, keys), 'videoBackground'); });
assert.equal(s.validate({ video: { rev: '00000000', bytes: 1 } }, keys), 'video');
assert.ok(homeHtml.indexOf('\nhtml.video, html.video body { background: transparent !important; }\n') !== -1);
assert.ok(/\n  aggiorna\(\);\n  mettiVideo\(\);\n  mettiCasa\(\);/.test(homeHtml), 'in disegna(), after the tiles');
// The Home's own code for it, with a page and a clock that only move when told.
function cinema(cfg) {
  var h = { cfg: cfg, ora: 0, timers: [], su: {}, classi: {}, fatti: [], sfondoChiesto: '', body: [] };
  h.setTimeout = function (f, ms) { return h.timers.push({ f: f, a: h.ora + ms }); };
  h.clearTimeout = function (n) { if (n) h.timers[n - 1] = null; };
  h.document = { hidden: false, body: { insertBefore: function (v) { h.body.unshift(v); v.parentNode = this; }, removeChild: function (v) { h.body.splice(h.body.indexOf(v), 1); v.parentNode = null; } },
    documentElement: { classList: { add: function (c) { h.classi[c] = true; }, remove: function (c) { delete h.classi[c]; } } },
    addEventListener: function (t, f) { (h.su[t] = h.su[t] || []).push(f); },
    createElement: function () {
      var v = { su: {}, paused: true, currentTime: 0, setAttribute: function () {}, removeAttribute: function (a) { delete v[a]; }, load: function () {},
        addEventListener: function (t, f) { v.su[t] = f; }, pause: function () { v.paused = true; h.fatti.push('pause'); },
        play: function () { h.fatti.push(h.document.hidden ? 'play hidden' : 'play'); v.paused = false; } }; // no promise, as old engines
      h.fatti.push('made');
      return v;
    } };
  var a = homeHtml.indexOf('/*\n * The video background'); assert.ok(a !== -1);
  vm.runInNewContext(homeHtml.slice(a, homeHtml.indexOf('/*\n * Icons that hide', a)), h);
  h.manda = function (t, e) { (h.su[t] || []).forEach(function (f) { f(e || {}); }); return h.did(); };
  h.did = function () { var f = h.fatti; h.fatti = []; return f; };
  // The time goes on by ms, each timer when due; a video that plays moves, unless it is stuck.
  h.passa = function (ms) {
    for (var fine = h.ora + ms; h.ora < fine;) {
      h.ora += 100;
      h.body.forEach(function (v) { if (!v.paused && !h.fermo) v.currentTime += 0.1; });
      h.timers.forEach(function (t, i) { if (t && t.a <= h.ora) { h.timers[i] = null; t.f(); } });
    }
    return h.did();
  };
  h.vista = function (si) { h.document.hidden = !si; return h.manda('visibilitychange'); };
  h.attese = function () { return h.timers.filter(Boolean).length; };
  return h;
}
var FILM = { src: 'file:///v/video-1.mp4', bytes: 9 };
// Off with a video stored, on with none, a config kept by 1.1.7: no element and no timer, whatever happens.
[{ videoBackground: false, video: FILM }, { videoBackground: true, video: null }, {}].forEach(function (c) {
  var h = cinema(c);
  h.mettiVideo();
  ['keydown', 'click', 'wheel', 'mousemove', 'webOSRelaunch'].forEach(function (t) { h.manda(t, { clientX: 1, clientY: 1 }); });
  h.vista(false); h.vista(true);
  assert.deepEqual(h.did(), []); assert.equal(h.timers.length, 0); assert.deepEqual(h.body, []); assert.deepEqual(h.classi, {});
});
(function () {
  var h = cinema({ videoBackground: true, video: FILM }), v, MIN5 = 5 * 60000;
  // After the Home is drawn and the picture is in; the page see-through only once it plays.
  h.sfondoChiesto = 'pic'; h.mettiVideo(); assert.deepEqual(h.did(), []);
  assert.deepEqual(h.passa(3000), [], 'the picture first');
  h.sfondoChiesto = ''; assert.deepEqual(h.passa(400), ['made', 'play']);
  v = h.body[0]; assert.ok(v.muted && v.loop); assert.equal(v.src, FILM.src); assert.deepEqual(h.classi, {});
  v.su.playing(); assert.ok(h.classi.video);
  // Drawn again, with another description of the same video too: it goes on.
  h.cfg = JSON.parse(JSON.stringify(h.cfg)); h.mettiVideo(); assert.deepEqual(h.did(), []); assert.equal(h.body[0], v);
  // Five minutes without a key pause it; a pointer event at the same place is no movement.
  h.manda('mousemove', { clientX: 1, clientY: 1 });
  assert.deepEqual(h.passa(MIN5 - 100), []); assert.deepEqual(h.manda('mousemove', { clientX: 1, clientY: 1 }), []);
  assert.deepEqual(h.passa(100), ['pause']); assert.ok(h.classi.video, 'its last frame stays');
  assert.deepEqual(h.passa(MIN5), []);
  // Each of these plays it again, and starts the five minutes again.
  [['keydown', {}], ['click', {}], ['wheel', {}], ['mousemove', { clientX: 2, clientY: 1 }], ['webOSRelaunch', {}]].forEach(function (e) {
    assert.deepEqual(h.manda(e[0], e[1]), ['play'], e[0]);
    assert.deepEqual(h.passa(MIN5 - 100), [], e[0]); assert.deepEqual(h.passa(100), ['pause'], e[0]);
  });
  h.manda('keydown'); h.did();
  // Hidden: nothing is played, by a key or a relaunch either, and no timer waits. Back: played, and it moves.
  v.paused = true; h.vista(false); h.manda('webOSRelaunch'); assert.equal(h.attese(), 0); assert.deepEqual(h.passa(MIN5), []);
  h.vista(true); assert.deepEqual(h.passa(5000), ['play']); assert.equal(h.body[0], v);
  // Back, and it does not move: made again once, the picture meanwhile; then no more until the next return.
  h.vista(false); h.vista(true); h.fermo = true;
  assert.deepEqual(h.passa(2400), ['play', 'pause', 'made', 'play']); assert.equal(h.body.length, 1); assert.notEqual(h.body[0], v); assert.deepEqual(h.classi, {});
  assert.deepEqual(h.passa(60000), []);
  // It cannot be played: the picture, the element away, and nothing more until the Home is left and comes back.
  h.fermo = false; h.body[0].su.playing(); h.body[0].su.error(); assert.deepEqual(h.did(), ['pause']);
  assert.deepEqual(h.body, []); assert.deepEqual(h.classi, {}); assert.deepEqual(h.passa(60000), []); assert.deepEqual(h.manda('keydown'), []);
  h.vista(false); h.vista(true); assert.deepEqual(h.passa(400), ['made', 'play']); h.body[0].su.playing();
  // Another video takes its place; turned off, or taken away, it goes at once, with its timers.
  v = h.body[0]; h.cfg = { videoBackground: true, video: { src: 'file:///v/video-2.mp4', bytes: 9 } }; h.mettiVideo();
  assert.deepEqual(h.body, []); assert.equal(v.src, undefined); assert.deepEqual(h.classi, {});
  h.passa(1000); assert.equal(h.body[0].src, 'file:///v/video-2.mp4'); h.body[0].su.playing();
  h.cfg = { videoBackground: true, video: null }; h.mettiVideo();
  assert.deepEqual(h.body, []); assert.deepEqual(h.classi, {}); assert.equal(h.attese(), 0);
  // Turned on while the Home is hidden: made when it shows.
  h.did(); h.document.hidden = true; h.cfg = { videoBackground: true, video: FILM }; h.mettiVideo(); assert.deepEqual(h.passa(5000), []);
  h.vista(true); assert.deepEqual(h.passa(400), ['made', 'play']);
})();
// The settings: the switch only with a video there, and no limit of time on its upload.
assert.ok(/<input type="checkbox" class="switch" id="video-bg" role="switch">/.test(paginaImpostazioni));
assert.ok(paginaImpostazioni.indexOf("$('video-bg').disabled = !cfg.video;") !== -1);
assert.ok(paginaImpostazioni.indexOf("x.timeout = type === 'video/mp4' ? 0 : type ? 120000 : 15000;") !== -1);
// The tiles' icons from the server, kept by the Home as data: shown at once the next time, before
// the server answers, and changed when the server's differs; not kept for the open apps' panel.
// The server answers when told to (rispondi), with the icon given or none, as when it is not up.
var ls = {}, scritte = 0, spazio = 1e9, attese = [];
function usato() { return Object.keys(ls).reduce(function (n, k) { return n + k.length + ls[k].length; }, 0); }
var icone = {
  cfg: { tiles: [], started: 1 }, server: fondi.server, bianche: {},
  localStorage: {
    getItem: function (k) { return ls.hasOwnProperty(k) ? ls[k] : null; },
    setItem: function (k, v) {
      if (usato() - (ls[k] || '').length + (ls.hasOwnProperty(k) ? 0 : k.length) + v.length > spazio) throw new Error('QuotaExceededError');
      scritte++; ls[k] = v;
    },
    removeItem: function (k) { delete ls[k]; },
    key: function (i) { return Object.keys(ls)[i]; },
    get length() { return Object.keys(ls).length; }
  },
  document: { createElement: function () { return { style: {} }; } },
  logoDi: function () { return ''; }, entitaCasa: function () { return null; },
  fatta: function (b) { return { src: b.src }; }, misuraBianca: function (img) { return img; },
  iconaBianca: function (url, cb) {
    attese.push(function (src) { if (!src) return cb(null); icone.bianche[url] = { src: 'white ' + src, w: 9, h: 9 }; cb(icone.fatta(icone.bianche[url])); });
  },
  datiIcona: function (url, cb) { attese.push(cb); }
};
function rispondi(src) { attese.splice(0).forEach(function (f) { f(src); }); }
function casella() {
  var b = { figli: [], appendChild: function (c) { b.figli.push(c); return c; } };
  Object.defineProperty(b, 'innerHTML', { set: function () { b.figli = []; } });
  b.parentNode = { replaceChild: function (n) { b.al = n; } };
  return b;
}
vm.runInNewContext(homeHtml.slice(homeHtml.indexOf('function iconaTv('), homeHtml.indexOf('\n// Up to fifty tiles')), icone);
var app = { id: 'some.app', title: 'Some App' }, box;
icone.cfg.tiles = [app];
// With logos: nothing kept, the server not up yet, as up to 1.1.0: the TV's icon from the server, which fails.
icone.riempi(box = casella(), app, 'logo')();
rispondi(null);
assert.equal(box.al.src, 'http://127.0.0.1:8090/icon?id=some.app&s=1'); assert.deepEqual(ls, {});
// The server up: its icon made white, shown and kept.
icone.cfg.started = 2;
icone.riempi(box = casella(), app, 'logo')();
assert.equal(box.figli.length, 0);
rispondi('A');
assert.equal(box.figli[0].src, 'white A');
assert.deepEqual(JSON.parse(ls['icon logo some.app']), { src: 'white A', w: 9, h: 9 });
// The next power on: the one kept, at once, and still there when the server does not answer.
icone.riempi(box = casella(), app, 'logo')();
assert.equal(box.figli[0].src, 'white A');
rispondi(null);
assert.equal(box.figli.length, 1); assert.equal(box.figli[0].src, 'white A'); assert.ok(!box.al);
// The server up with the same icon: nothing drawn again, nothing written.
scritte = 0;
icone.riempi(box = casella(), app, 'logo')();
var prima = box.figli[0];
rispondi('A');
assert.equal(box.figli[0], prima); assert.equal(scritte, 0);
// The app updated with another icon: that one, kept instead.
icone.riempi(box = casella(), app, 'logo')();
rispondi('B');
assert.equal(box.figli.length, 1); assert.equal(box.figli[0].src, 'white B');
assert.equal(JSON.parse(ls['icon logo some.app']).src, 'white B');
// An open app in the panel, not a tile: shown, not kept.
icone.riempi(box = casella(), { id: 'other.app', title: 'Other' }, 'logo')();
rispondi('C');
assert.equal(box.figli[0].src, 'white C'); assert.ok(!ls['icon logo other.app']);
// With app icons: the server's at first, kept; then the one kept at once; then the server's when it differs.
icone.riempi(box = casella(), app, 'icon')();
assert.equal(box.al.src, 'http://127.0.0.1:8090/icon?id=some.app&s=2');
rispondi('data:D');
assert.deepEqual(JSON.parse(ls['icon icon some.app']), { src: 'data:D' });
icone.riempi(box = casella(), app, 'icon')();
assert.equal(box.al.src, 'data:D');
rispondi(null);
assert.equal(box.al.src, 'data:D');
icone.riempi(box = casella(), app, 'icon')();
rispondi('data:E');
assert.equal(box.al.src, 'data:E'); assert.equal(JSON.parse(ls['icon icon some.app']).src, 'data:E');
// A tile taken away, or another style: its icon goes; the rest of what the Home keeps stays.
ls.config = '{}'; ls.port = '8090'; ls['icon logo gone.app'] = '{}';
icone.togliIcone({ 'icon logo some.app': true });
assert.deepEqual(Object.keys(ls).sort(), ['config', 'icon logo some.app', 'port']);
assert.ok(/togliIcone\(resta\);/.test(homeHtml) && /resta\['icon ' \+ modo \+ ' ' \+ v\.id\] = true;/.test(homeHtml), 'the Home lets go of the icons of tiles gone');
// The storage full: an icon is not kept, and the config is, in the icons' place.
spazio = usato() + 10;
icone.tieni('icon logo new.app', JSON.stringify({ src: 'a long icon, more than ten' }));
assert.ok(!ls['icon logo new.app']);
icone.tieni('config', '{"tiles":[1,2,3]}');
assert.equal(ls.config, '{"tiles":[1,2,3]}'); assert.ok(!ls['icon logo some.app']);
assert.ok(/tieni\('config', j\);/.test(homeHtml), 'the Home keeps its config before the icons');
// On the left as always; on the right, the clock and the weather moved by their ink's distance from the edge.
function finto(testo, piccolo) {
  return { style: {}, textContent: testo, getElementsByTagName: function (t) { return t === 'small' && piccolo ? [piccolo] : []; } };
}
var oraS = finto('8:41'), meteoS = finto('Rome \u00b7 12\u00b0');
logos.allineaOra(oraS, meteoS, { clockStyle: 'digital' });
assert.deepEqual([oraS.style.marginLeft, oraS.style.marginRight, meteoS.style.marginRight], ['-0.099em', '', '']);
logos.getComputedStyle = function (el) { return el.css; };
var oraD = finto('21:47'), meteoD = finto('Rome \u00b7 12\u00b0');
oraD.css = { fontSize: '150px', letterSpacing: '-3px' }; meteoD.css = { fontSize: '34px' };
logos.allineaOra(oraD, meteoD, { clockStyle: 'thin', clockSide: 'right' });
assert.equal(oraD.style.marginLeft, '');
assert.ok(Math.abs(parseFloat(oraD.style.marginRight) - -(logos.RIENTRO_DX.thin[7] * 150 - 3)) < 1e-9, oraD.style.marginRight);
assert.ok(Math.abs(parseFloat(meteoD.style.marginRight) - -(logos.RIENTRO_DX.deg * 34)) < 1e-9, meteoD.style.marginRight);
var pm = finto('PM'); pm.css = { fontSize: '52px', letterSpacing: '1.04px' };
var oraP = finto('9:41PM', pm);
logos.allineaOra(oraP, finto(''), { clockStyle: 'classic', clockSide: 'right' });
assert.ok(Math.abs(parseFloat(oraP.style.marginRight) - -(logos.RIENTRO_DX.classic[10] * 52 + 1.04)) < 1e-9, oraP.style.marginRight);
assert.ok(homeHtml.indexOf('#ora { font-size: 150px; font-weight: 200; line-height: 1; letter-spacing: -.02em; }') !== -1, 'the default clock rule is unchanged');
['classic', 'mono', 'rounded', 'digital'].forEach(function (n) {
  var f = path.join(__dirname, '..', 'app', 'clock', n + '.woff2');
  assert.equal(fs.readFileSync(f).slice(0, 4).toString(), 'wOF2', n);
  assert.ok(/SIL Open Font License, Version 1\.1/.test(fs.readFileSync(path.join(__dirname, '..', 'app', 'clock', 'OFL-' + n + '.txt'), 'utf8')), n + ' licence');
  assert.ok(homeHtml.indexOf('url(clock/' + n + '.woff2)') !== -1, n + ' in the Home');
});
assert.equal(logos.logoDi({ id: 'web.k3x9', title: 'Netflix', url: 'https://a.it' }, 'icon'), '');
assert.deepEqual(JSON.parse(JSON.stringify(logos.apertura({ id: 'web.k3x9', url: 'https://a.it/' }, 'com.webos.app.browser'))),
  { id: 'com.webos.app.browser', params: { target: 'https://a.it/' } });
assert.deepEqual(JSON.parse(JSON.stringify(logos.apertura({ id: 'netflix' }, 'com.webos.app.browser'))), { id: 'netflix' });
 // not free everywhere on Commons: the TV's icon
assert.equal(logos.logoDi({ id: 'com.tvweb.dashboard', title: 'Glasshouse' }, 'logo'), 'glasshouse');
assert.equal(logos.logoDi({ id: 'space.nuvio.webos', title: 'Nuvio TV' }, 'logo'), ''); // GPL-3.0 logo, not taken: the TV's icon
// Live TV shows the TV unless a device is picked; every device, TV and media player
// included (issue #4), can be picked, has a picture, and is one the server accepts.
assert.equal(logos.logoDi({ id: 'com.webos.app.livetv', title: 'Live TV', device: 'hdmi' }, 'logo'), 'hdmi');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi1', title: 'Antenna', device: 'tv' }, 'logo'), 'tv');
assert.equal(logos.logoDi({ id: 'com.webos.app.hdmi1', title: 'Decoder Sky' }, 'logo'), 'media');
assert.equal(logos.apparecchioAuto({ id: 'com.webos.app.livetv', title: 'Live TV' }), 'tv');
assert.equal(logos.apparecchioAuto({ id: 'com.webos.app.hdmi2', title: 'HDMI 2' }), 'hdmi');
assert.equal(logos.indovinaApparecchio('Xbox One'), 'xbox'); // not a "box"
logos.APPARECCHI.forEach(function (a) {
  assert.ok(logos.SIMPLE_ICONS[a.logo] || logos.IMMAGINI[a.logo] || logos.ICONE[a.logo], 'a picture for ' + a.id);
});
assert.deepEqual(s.DEVICES.slice().sort(), logos.APPARECCHI.map(function (a) { return a.id; }).sort());
assert.deepEqual(s.validate({ tiles: [{ id: 'com.webos.app.livetv', title: 'Live TV', device: 'tv' }] }, keys),
  { tiles: [{ id: 'com.webos.app.livetv', title: 'Live TV', device: 'tv' }] });
assert.equal(s.validate({ tiles: [{ id: 'netflix', title: 'Netflix', device: 'tv' }] }, keys), 'tiles');

// Guards.
assert.ok(s.isLocal('192.168.0.20') && s.isLocal('::ffff:10.1.2.3') && s.isLocal('127.0.0.1') && s.isLocal('fe80::1'));
assert.ok(!s.isLocal('8.8.8.8') && !s.isLocal('172.32.0.1') && !s.isLocal('2001:db8::1'));
assert.ok(s.hostOk({ headers: { host: '192.168.1.50:8090' } }) && s.hostOk({ headers: { host: 'localhost:8090' } }));
assert.ok(!s.hostOk({ headers: { host: 'evil.example:8090' } }) && !s.hostOk({ headers: {} }));

// A JPEG's size from its frame header; anything else is not one.
var jpeg = fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'godrevy.jpg'));
var thumbJpeg = fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'thumbs', 'night.jpg'));
var mineA, mine3 = []; // ids of pictures uploaded in the checks
// A logo of yours: Sky Q's white picture is a PNG with transparency, 647 × 236.
var logoPng = fs.readFileSync(path.join(__dirname, '..', 'app', 'logos', 'skyq.png')), logoA;
function pngWith(at, value) { var b = Buffer.from ? Buffer.from(logoPng) : new Buffer(logoPng); b.writeUInt32BE(value, at); return b; }
function png(b) { return { headers: { 'Content-Type': 'image/png' }, body: b }; }
function upload(file, cb) {
  req('POST', '/api/background', { headers: { 'Content-Type': 'image/jpeg' }, body: fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', file)) }, cb);
}
// The copies for the Home, made a moment after each change (df is asked first): looked at
// until they are the pictures expected, by id, each the same bytes as the picture uploaded.
function owned(ids, cb, dir, data) {
  dir = dir || env.LIGHTKEEPER_OWN; data = data || env.LIGHTKEEPER_DATA;
  var want = ids.map(function (id) { return id + '.jpg'; }).sort();
  (function look(n) {
    var got = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    if (JSON.stringify(got) !== JSON.stringify(want) && n) return setTimeout(function () { look(n - 1); }, 50);
    assert.deepEqual(got, want, 'copies for the Home');
    want.forEach(function (f) { assert.deepEqual(fs.readFileSync(path.join(dir, f)), fs.readFileSync(path.join(data, 'backgrounds', f)), f); });
    cb();
  })(40);
}
assert.deepEqual(s.jpegSize(jpeg), { width: 1920, height: 1080 });
assert.equal(s.jpegSize(fs.readFileSync(path.join(__dirname, '..', 'app', 'icon.png'))), null);

// Keys this TV's filters name.
assert.deepEqual(s.keysOnTv().map(function (k) { return k.key; }), ['netflix', 'amazon', 'info', 'red', 'green', 'yellow', 'blue']);

var mapFile = path.join(env.LIGHTKEEPER_TVWEB, 'remotekeys.json');
fs.writeFileSync(mapFile, JSON.stringify({ keys: { netflix: 'cdp-30' }, starting: '' }));

s.applyKey('home', function (state) {
  // No filter in the chain yet: GlassHouse is restarted to put it there.
  assert.equal(state, 'pending');
  var j = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  assert.equal(j.home, 'io.github.chiotas.lightkeeper');
  assert.deepEqual(j.keys, { netflix: 'cdp-30' }); // GlassHouse's own key left alone
  fs.writeFileSync(path.join(FAKE, 'chain-has-filter'), '');
  s.applyKey('red', function (state2) {
    assert.equal(state2, 'active');
    var j2 = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
    assert.equal(j2.home, undefined);
    assert.deepEqual(j2.keys, { netflix: 'cdp-30', red: 'io.github.chiotas.lightkeeper' });
    var log = fs.readFileSync(path.join(FAKE, 'calls.log'), 'utf8');
    assert.ok(log.indexOf('"red":"io.github.chiotas.lightkeeper"') !== -1, 'configd written');
    s.applyKey('none', function (state3) {
      assert.equal(state3, 'off');
      assert.deepEqual(JSON.parse(fs.readFileSync(mapFile, 'utf8')).keys, { netflix: 'cdp-30' });
      httpChecks();
    });
  });
});

function req(method, p, opts, cb) {
  opts = opts || {};
  var port = opts.port || 18090;
  var headers = { Host: opts.host || '127.0.0.1:' + port };
  Object.keys(opts.headers || {}).forEach(function (k) { headers[k] = opts.headers[k]; });
  var r = http.request({ host: '127.0.0.1', port: port, method: method, path: p, headers: headers }, function (res) {
    var parts = [];
    res.on('data', function (d) { parts.push(d); });
    res.on('end', function () {
      var raw = Buffer.concat(parts), j = null;
      try { j = JSON.parse(raw.toString()); } catch (e) {}
      cb(res.statusCode, j, res.headers, raw);
    });
  });
  if (opts.body) r.write(opts.body);
  r.end();
}

function json(o) { return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }; }
// The boot hook's mark for a new time the TV is on, written whole: the server also reads it
// a moment after each change, when it makes the copies for the Home, and could find it empty.
function newSession(mark) { fs.writeFileSync(env.LIGHTKEEPER_SESSION + '.tmp', mark); fs.renameSync(env.LIGHTKEEPER_SESSION + '.tmp', env.LIGHTKEEPER_SESSION); }

function httpChecks() {
  var child = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'service', 'server.js')], { env: process.env, stdio: 'inherit' });
  var steps = [
    function (next) { req('GET', '/api/config', {}, function (st, j, h) {
      assert.equal(st, 200); assert.equal(h['access-control-allow-origin'], '*');
      assert.equal(j.pin, undefined); assert.equal(j.pinSet, false); next(); }); },
    function (next) { setTimeout(next, 600); }, // the first start picks the tiles
    function (next) { req('GET', '/api/config', {}, function (st, j) {
      assert.deepEqual(j.tiles.map(function (t) { return t.id; }), ['netflix', 'amazon', 'youtube.leanback.v4', 'cdp-30', 'spotify-beehive']);
      assert.deepEqual(j.appsGone, []); next(); }); },
    // A tile whose app the TV does not list: in the config, named for the Home to leave out (#19).
    function (next) { req('GET', '/api/config', {}, function (st0, j0) {
      var tiles = [{ id: 'netflix', title: 'Netflix' }, { id: 'com.spotify.app', title: 'Spotify' }, { id: 'com.webos.app.hdmi4', title: 'HDMI 4' }];
      req('POST', '/api/config', json({ tiles: tiles }), function (st, j) {
        assert.equal(st, 200); assert.deepEqual(j.config.appsGone, ['com.spotify.app']);
        req('GET', '/api/config', {}, function (st2, j2) {
          assert.equal(j2.tiles.length, 3); assert.deepEqual(j2.appsGone, ['com.spotify.app']);
          req('POST', '/api/config', json({ tiles: j0.tiles }), function (st3, j3) { assert.deepEqual(j3.config.tiles, j0.tiles); next(); });
        });
      });
    }); },
    function (next) { req('GET', '/api/config', { host: 'evil.example:18090' }, function (st) { assert.equal(st, 403); next(); }); },
    function (next) { req('POST', '/api/config', { headers: { 'Content-Type': 'text/plain' }, body: '{"clock":"12"}' }, function (st) { assert.equal(st, 415); next(); }); },
    function (next) { var o = json({ clock: '12' }); o.headers.Origin = 'http://evil.example'; req('POST', '/api/config', o, function (st) { assert.equal(st, 415); next(); }); },
    function (next) { req('POST', '/api/config', json({ clock: '12', veil: 60 }), function (st, j) { assert.equal(st, 200); assert.equal(j.config.clock, '12'); next(); }); },
    // Transparency: the standard values until changed; out of range, the whole change is refused; then back.
    function (next) { req('GET', '/api/config', {}, function (st, j) {
      assert.deepEqual([j.clockOpacity, j.weatherOpacity, j.tilesOpacity, j.selectedOpacity], [100, 90, 72, 100]);
      req('POST', '/api/config', json({ clockOpacity: 50, weatherOpacity: 40, tilesOpacity: 10, selectedOpacity: 80 }), function (st1, j1) {
        assert.equal(st1, 200); assert.deepEqual([j1.config.clockOpacity, j1.config.weatherOpacity, j1.config.tilesOpacity, j1.config.selectedOpacity], [50, 40, 10, 80]);
        req('POST', '/api/config', json({ clockOpacity: 0, selectedOpacity: 0 }), function (st2, j2) {
          assert.equal(st2, 400); assert.equal(j2.error, 'invalid: selectedOpacity');
          req('POST', '/api/config', json({ clockOpacity: 100, weatherOpacity: 90, tilesOpacity: 72, selectedOpacity: 100 }), function (st3, j3) {
            assert.equal(st3, 200); assert.equal(j3.config.clockOpacity, 100); assert.equal(j3.config.tilesOpacity, 72); next();
          });
        });
      });
    }); },
    function (next) { req('POST', '/api/config', json({ run: 'rm -rf /' }), function (st, j) { assert.equal(st, 400); assert.equal(j.error, 'invalid: run'); next(); }); },
    // The key renews its own status: a GlassHouse that came up after Lightkeeper
    // (or, as here, a filter that only now reaches the chain) is found by a read
    // of the settings, with no restart of the server. The read that asks answers
    // with the old word; the next carries the new one.
    function (next) {
      try { fs.unlinkSync(path.join(FAKE, 'chain-has-filter')); } catch (e) {}
      req('POST', '/api/config', json({ key: 'home' }), function (st, j) {
        assert.equal(st, 200); assert.equal(j.keyStatus, 'pending'); next(); });
    },
    function (next) {
      fs.writeFileSync(path.join(FAKE, 'chain-has-filter'), '');
      req('GET', '/api/config', {}, function (st, j) {
        assert.equal(j.keyStatus, 'pending');
        setTimeout(function () {
          req('GET', '/api/config', {}, function (st2, j2) {
            assert.equal(j2.keyStatus, 'active'); next(); });
        }, 400);
      });
    },
    // The clock in the city's time: refused with no weather city, taken with one, off when the city goes.
    function (next) { req('POST', '/api/config', json({ cityTime: true }), function (st, j) {
      assert.equal(st, 400); assert.ok(/needs a city for the weather/.test(j.error), j.error); next(); }); },
    function (next) { req('POST', '/api/config', json({ weather: { name: 'Stradella', lat: 45.08, lon: 9.3 }, cityTime: true }), function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.cityTime, true); next(); }); },
    function (next) { req('POST', '/api/config', json({ weather: null }), function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.weather, null); assert.equal(j.config.cityTime, false); next(); }); },
    function (next) { req('GET', '/api/tv', {}, function (st, j) {
      assert.equal(st, 200);
      assert.deepEqual(j.inputs.map(function (i) { return i.title; }), ['HDMI 1', 'HDMI 2', 'Game console', 'Live TV']);
      assert.ok(j.apps.every(function (a) { return a.id !== 'io.github.chiotas.lightkeeper' && !/hdmi/.test(a.id); }));
      assert.deepEqual(j.apps.filter(function (a) { return /settings/.test(a.id); }), [{ id: 'com.palm.app.settings', title: 'LG Settings' }]); next(); }); },
    // Its tile, with the hidden app's own icon from the TV.
    function (next) { req('GET', '/icon?id=com.palm.app.settings', {}, function (st, j, h) { assert.equal(st, 200); assert.equal(h['content-type'], 'image/png'); next(); }); },
    function (next) { req('GET', '/icon?id=netflix', {}, function (st, j, h) { assert.equal(st, 200); assert.equal(h['content-type'], 'image/png'); next(); }); },
    function (next) { req('GET', '/icon?id=..%2F..%2Fetc', {}, function (st) { assert.equal(st, 400); next(); }); },
    function (next) { req('GET', '/backgrounds/index.json', {}, function (st, j) { assert.equal(st, 200); assert.equal(j[0].id, 'godrevy'); next(); }); },
    function (next) { req('GET', '/backgrounds/..%2Fappinfo.json', {}, function (st) { assert.equal(st, 404); next(); }); },
    function (next) { req('GET', '/backgrounds/thumbs/night.jpg', {}, function (st, j, h) { assert.equal(st, 200); assert.equal(h['content-type'], 'image/jpeg'); next(); }); },
    function (next) { req('POST', '/api/background', { headers: { 'Content-Type': 'image/jpeg' }, body: 'GIF89a not a jpeg' }, function (st) { assert.equal(st, 400); next(); }); },
    // A picture of yours: added, chosen at once, kept under its own id with a small copy.
    function (next) { req('POST', '/api/background', { headers: { 'Content-Type': 'image/jpeg' }, body: jpeg }, function (st, j) {
      assert.equal(st, 200); assert.ok(/^my-[0-9a-f]{8}$/.test(j.id), j.id);
      assert.deepEqual(j.config.background, { custom: true, id: j.id, rev: 1 }); assert.deepEqual(j.config.mine, [j.id]);
      mineA = j.id;
      req('POST', '/api/background/thumb?id=' + mineA, { headers: { 'Content-Type': 'image/jpeg' }, body: thumbJpeg }, function (st2) {
        assert.equal(st2, 200);
        req('GET', '/mine/' + mineA + '-thumb.jpg', {}, function (st3, j3, h3, raw3) {
          assert.equal(st3, 200); assert.equal(raw3.length, thumbJpeg.length);
          req('GET', '/background.jpg', {}, function (st4, j4, h4, raw4) { assert.equal(raw4.length, jpeg.length); owned([mineA], next); });
        });
      });
    }); },
    function (next) { req('POST', '/api/background/thumb?id=my-00000000', { headers: { 'Content-Type': 'image/jpeg' }, body: thumbJpeg }, function (st) { assert.equal(st, 404); next(); }); },
    function (next) { req('POST', '/api/background/thumb?id=' + mineA, { headers: { 'Content-Type': 'image/jpeg' }, body: jpeg }, function (st) { assert.equal(st, 400); next(); }); },
    // Choosing one of the app's backgrounds leaves the picture in the list, and its copy for the Home goes;
    // taking it away removes both files.
    function (next) { req('POST', '/api/config', json({ preset: 'night' }), function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.preset, 'night'); assert.equal(j.config.background.custom, false);
      assert.deepEqual(j.config.mine, [mineA]); assert.ok(fs.existsSync(path.join(env.LIGHTKEEPER_DATA, 'backgrounds', mineA + '.jpg')));
      owned([], function () { req('DELETE', '/api/background?id=' + mineA, {}, function (st2, j2) {
        assert.equal(st2, 200); assert.deepEqual(j2.config.mine, []); assert.equal(j2.config.preset, 'night');
        assert.deepEqual(fs.readdirSync(path.join(env.LIGHTKEEPER_DATA, 'backgrounds')), []);
        req('GET', '/mine/' + mineA + '.jpg', {}, function (st3) { assert.equal(st3, 404); next(); });
      }); });
    }); },
    // A random background for each time the TV is on: off, nothing changes.
    function (next) { req('GET', '/api/config', {}, function (st, j) { assert.equal(j.backgroundNow, null); assert.equal(j.preset, 'night'); next(); }); },
    function (next) {
      newSession('s0\n');
      req('POST', '/api/config', json({ randomBackground: true }), function (st, j) {
        assert.equal(st, 200); assert.ok(BACKGROUNDS.indexOf(j.config.backgroundNow) !== -1, j.config.backgroundNow);
        var first = j.config.backgroundNow, seen = [first];
        req('GET', '/api/config', {}, function (st2, j2) {
          assert.equal(j2.backgroundNow, first, 'the same while the TV stays on');
          (function next1(n) {
            if (n === 12) { assert.ok(seen.length > 3); return next(); }
            newSession('s' + (n + 1) + '\n');
            req('GET', '/api/config', {}, function (st3, j3) {
              assert.notEqual(j3.backgroundNow, seen[seen.length - 1], 'never twice in a row');
              assert.equal(JSON.parse(fs.readFileSync(path.join(env.LIGHTKEEPER_DATA, 'background-session.json'), 'utf8')).now, j3.backgroundNow);
              seen.push(j3.backgroundNow);
              next1(n + 1);
            });
          })(0);
        });
      });
    },
    // Two ticked: one, then the other; one or none ticked: the chosen background, as when off.
    function (next) {
      req('POST', '/api/config', json({ backgroundPool: ['night', 'dawn'] }), function (st, j) {
        var a = j.config.backgroundNow;
        assert.ok(a === 'night' || a === 'dawn', a);
        newSession('pair\n');
        req('GET', '/api/config', {}, function (st2, j2) {
          assert.equal(j2.backgroundNow, a === 'night' ? 'dawn' : 'night');
          req('POST', '/api/config', json({ backgroundPool: ['night'] }), function (st3, j3) {
            assert.equal(j3.config.backgroundNow, null);
            req('POST', '/api/config', json({ backgroundPool: [] }), function (st4, j4) {
              assert.equal(j4.config.backgroundNow, null);
              req('POST', '/api/config', json({ backgroundPool: null, randomBackground: false }), function (st5, j5) {
                assert.equal(j5.config.backgroundNow, null); assert.equal(j5.config.preset, 'night'); next();
              });
            });
          });
        });
      });
    },
    // Short of space: refused, nothing written, and the page told how much is kept free.
    function (next) {
      fs.writeFileSync(path.join(tmp, 'df-free'), String(64 * 1024 + 100)); // 100 KB over the margin
      upload('godrevy.jpg', function (st, j) {
        assert.equal(st, 507); assert.equal(j.error, 'space'); assert.equal(j.keepFree, 64 * 1024 * 1024);
        assert.deepEqual(fs.readdirSync(path.join(env.LIGHTKEEPER_DATA, 'backgrounds')), []);
        fs.writeFileSync(path.join(tmp, 'df-free'), '10485760');
        next();
      });
    },
    // Three pictures, no limit on how many: each chosen as it comes; any can be chosen again; sizes and free space listed.
    function (next) {
      (function more(files) {
        if (!files.length) return owned([mine3[2]], next); // the one chosen last
        upload(files[0], function (st, j) {
          assert.equal(st, 200); mine3.push(j.id);
          assert.deepEqual(j.config.mine, mine3); assert.equal(j.config.background.id, j.id);
          more(files.slice(1));
        });
      })(['godrevy.jpg', 'night.jpg', 'dawn.jpg']);
    },
    function (next) { req('GET', '/api/backgrounds', {}, function (st, j) {
      assert.equal(st, 200); assert.deepEqual(j.mine.map(function (m) { return m.id; }), mine3);
      assert.deepEqual(j.mine.map(function (m) { return m.bytes; }), ['godrevy.jpg', 'night.jpg', 'dawn.jpg'].map(function (f) {
        return fs.statSync(path.join(__dirname, '..', 'app', 'backgrounds', f)).size; }));
      assert.equal(j.free, 10485760 * 1024); next(); }); },
    function (next) { req('POST', '/api/config', json({ preset: mine3[1] }), function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.background.id, mine3[1]); assert.equal(j.config.preset, 'night');
      req('GET', '/background.jpg', {}, function (st2, j2, h2, raw) {
        assert.equal(raw.length, fs.statSync(path.join(__dirname, '..', 'app', 'backgrounds', 'night.jpg')).size);
        req('POST', '/api/config', json({ preset: 'my-00000000' }), function (st3) { assert.equal(st3, 400); owned([mine3[1]], next); });
      });
    }); },
    // The random pick with pictures of yours: two ticked alternate; one taken away leaves too few.
    function (next) { req('POST', '/api/config', json({ randomBackground: true, backgroundPool: [mine3[0], mine3[2]] }), function (st, j) {
      assert.equal(st, 200);
      var a = j.config.backgroundNow;
      assert.ok(a === mine3[0] || a === mine3[2], a);
      // A copy of the one picked for this time the TV is on, beside the chosen one's; the next time, the next one's.
      owned([mine3[1], a], function () {
      newSession('mine\n');
      req('GET', '/api/config', {}, function (st2, j2) {
        assert.equal(j2.backgroundNow, a === mine3[0] ? mine3[2] : mine3[0]);
        owned([mine3[1], j2.backgroundNow], function () {
        req('GET', '/mine/' + j2.backgroundNow + '.jpg', {}, function (st3) {
          assert.equal(st3, 200);
          req('DELETE', '/api/background?id=' + mine3[2], {}, function (st4, j4) {
            assert.deepEqual(j4.config.backgroundPool, [mine3[0]]); assert.equal(j4.config.backgroundNow, null);
            assert.deepEqual(j4.config.mine, [mine3[0], mine3[1]]); assert.equal(j4.config.background.id, mine3[1], 'the chosen one stays');
            owned([mine3[1]], function () {
              req('POST', '/api/config', json({ randomBackground: false, backgroundPool: null }), function () { owned([mine3[1]], next); });
            });
          });
        });
        });
      });
      });
    }); },
    // Short of space where the app is: no copy, and the old one gone all the same; with room again, made.
    function (next) {
      fs.writeFileSync(path.join(tmp, 'df-free'), String(64 * 1024 + 10)); // 10 KB over the margin
      req('POST', '/api/config', json({ preset: mine3[0] }), function (st, j) {
        assert.equal(st, 200); assert.equal(j.config.background.id, mine3[0]);
        owned([], function () {
          fs.writeFileSync(path.join(tmp, 'df-free'), '10485760');
          req('POST', '/api/config', json({ preset: mine3[0] }), function () { owned([mine3[0]], next); });
        });
      });
    },
    // Open apps: off by default, and then the TV is not even asked.
    // Logos of yours: only a PNG with transparency up to 2000 × 240, under a name the server picks.
    function (next) { req('POST', '/api/logo', png(jpeg), function (st) { assert.equal(st, 400); next(); }); },
    function (next) { req('POST', '/api/logo', { headers: { 'Content-Type': 'application/json' }, body: logoPng }, function (st) { assert.equal(st, 415); next(); }); },
    function (next) { req('POST', '/api/logo', png(logoPng.slice(0, logoPng.length - 12)), function (st) { assert.equal(st, 400); next(); }); }, // no IEND
    function (next) { req('POST', '/api/logo', png(pngWith(20, 241)), function (st) { assert.equal(st, 400); next(); }); }, // 241 tall
    function (next) { req('POST', '/api/logo', png(pngWith(16, 2001)), function (st) { assert.equal(st, 400); next(); }); }, // 2001 wide
    function (next) { var b = pngWith(16, 647); b[25] = 2; req('POST', '/api/logo', png(b), function (st) { assert.equal(st, 400); next(); }); }, // no alpha
    function (next) { var big = Buffer.concat([logoPng, Buffer.alloc ? Buffer.alloc(1024 * 1024) : new Buffer(1024 * 1024)]);
      req('POST', '/api/logo', png(big), function (st) { assert.equal(st, 413); next(); }); },
    function (next) { req('POST', '/api/config', json({ myLogos: { 'up-00000000': [10, 10] } }), function (st, j) { assert.equal(st, 400); assert.equal(j.error, 'invalid: myLogos'); next(); }); },
    function (next) { req('POST', '/api/logo', png(logoPng), function (st, j) {
      assert.equal(st, 200); assert.ok(/^up-[0-9a-f]{8}$/.test(j.id), j.id);
      assert.deepEqual(j.config.myLogos, (function () { var o = {}; o[j.id] = [647, 236]; return o; })());
      logoA = j.id;
      assert.deepEqual(fs.readdirSync(path.join(env.LIGHTKEEPER_DATA, 'logos')), [logoA + '.png']);
      req('GET', '/mylogos/' + logoA + '.png', {}, function (st2, j2, h2, raw2) {
        assert.equal(st2, 200); assert.equal(h2['content-type'], 'image/png'); assert.equal(raw2.length, logoPng.length);
        req('GET', '/mylogos/..%2Fconfig.json', {}, function (st3) { assert.equal(st3, 404); next(); });
      }); }); },
    // Chosen for a tile, an input too; an id it does not have is dropped, the tile kept.
    function (next) { req('GET', '/api/config', {}, function (st, j) {
      var tiles = j.tiles.slice(0, 2).concat([{ id: 'com.webos.app.hdmi1', title: 'HDMI 1' }]);
      tiles[0].logo = logoA; tiles[2].logo = logoA;
      req('POST', '/api/config', json({ tiles: [{ id: 'netflix', title: 'Netflix', logo: 'up-00000000' }] }), function (st2, j2) {
        assert.equal(st2, 200); assert.deepEqual(j2.config.tiles, [{ id: 'netflix', title: 'Netflix' }]);
        req('POST', '/api/config', json({ tiles: tiles }), function (st3, j3) {
          assert.equal(st3, 200); assert.equal(j3.config.tiles[0].logo, logoA); assert.equal(j3.config.tiles[2].logo, logoA); next();
        });
      }); }); },
    // Taken away: the tiles go back to their own logo, and the file is gone.
    function (next) { req('DELETE', '/api/logo?id=bad', {}, function (st) { assert.equal(st, 400); next(); }); },
    function (next) { req('DELETE', '/api/logo?id=' + logoA, {}, function (st, j) {
      assert.equal(st, 200); assert.deepEqual(j.config.myLogos, {});
      assert.ok(j.config.tiles.every(function (t) { return t.logo === undefined; }));
      assert.deepEqual(fs.readdirSync(path.join(env.LIGHTKEEPER_DATA, 'logos')), []);
      req('GET', '/mylogos/' + logoA + '.png', {}, function (st2) { assert.equal(st2, 404); next(); }); }); },
    // A second settings page still showing the logo saves its tiles all the same, without it.
    function (next) { req('POST', '/api/config', json({ tiles: [{ id: 'netflix', title: 'Netflix', logo: logoA }, { id: 'youtube.leanback.v4', title: 'YouTube' }] }), function (st, j) {
      assert.equal(st, 200); assert.deepEqual(j.config.tiles, [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }]); next(); }); },
    function (next) {
      fs.writeFileSync(RUNNING, 'netflix\n');
      req('GET', '/api/open', { headers: { Origin: 'null' } }, function (st, j) {
        assert.equal(st, 200); assert.deepEqual(j.apps, []);
        assert.ok(!/applicationManager\/running/.test(fs.readFileSync(path.join(FAKE, 'calls.log'), 'utf8')), 'running not asked');
        var o = json({ all: true }); o.headers.Origin = 'null';
        req('POST', '/api/close', o, function (st2) { assert.equal(st2, 409); next(); });
      });
    },
    function (next) { req('POST', '/api/config', json({ openApps: 'yes' }), function (st, j) { assert.equal(st, 400); assert.equal(j.error, 'invalid: openApps'); next(); }); },
    function (next) { req('POST', '/api/config', json({ openApps: true }), function (st, j) { assert.equal(st, 200); assert.equal(j.config.openApps, true); next(); }); },
    // On, from the Home's file:// page.
    function (next) {
      fs.writeFileSync(RUNNING, 'netflix\ncom.webos.app.home\nio.github.chiotas.lightkeeper\ncom.webos.app.hdmi1\nyoutube.leanback.v4\n');
      req('GET', '/api/open', { headers: { Origin: 'null' } }, function (st, j, h) {
        assert.equal(st, 200); assert.equal(h['access-control-allow-origin'], 'null');
        assert.deepEqual(j.apps.map(function (a) { return a.id; }), ['netflix', 'youtube.leanback.v4']); next(); }); },
    function (next) { req('GET', '/api/open', { headers: { Origin: 'http://evil.example' } }, function (st) { assert.equal(st, 403); next(); }); },
    function (next) { req('OPTIONS', '/api/close', { headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' } }, function (st, j, h) {
      assert.equal(st, 204); assert.equal(h['access-control-allow-origin'], 'null'); assert.equal(h['access-control-allow-headers'], 'Content-Type'); next(); }); },
    function (next) { req('POST', '/api/close', { headers: { Origin: 'null', 'Content-Type': 'text/plain' }, body: '{"all":true}' }, function (st) { assert.equal(st, 415); next(); }); },
    function (next) { var o = json({ id: 'com.webos.app.hdmi1' }); o.headers.Origin = 'null'; req('POST', '/api/close', o, function (st, j) {
      assert.equal(st, 200); assert.deepEqual(j.closed, []); assert.equal(j.apps.length, 2); next(); }); },
    function (next) { var o = json({ id: 'netflix' }); o.headers.Origin = 'null'; req('POST', '/api/close', o, function (st, j) {
      assert.deepEqual(j.closed, ['netflix']); assert.deepEqual(j.apps.map(function (a) { return a.id; }), ['youtube.leanback.v4']); next(); }); },
    function (next) { var o = json({ all: true }); o.headers.Origin = 'null'; req('POST', '/api/close', o, function (st, j) {
      assert.deepEqual(j.closed, ['youtube.leanback.v4']); assert.deepEqual(j.apps, []);
      var calls = fs.readFileSync(path.join(FAKE, 'calls.log'), 'utf8').split('\n').filter(function (l) { return /closeByAppId/.test(l); });
      assert.deepEqual(calls, ['luna://com.webos.applicationManager/closeByAppId {"id":"netflix"}', 'luna://com.webos.applicationManager/closeByAppId {"id":"youtube.leanback.v4"}']);
      assert.equal(fs.readFileSync(RUNNING, 'utf8'), 'com.webos.app.home\nio.github.chiotas.lightkeeper\ncom.webos.app.hdmi1\n');
      fs.unlinkSync(RUNNING);
      next(); }); },
    function (next) { req('POST', '/api/pin', json({ pin: '12' }), function (st) { assert.equal(st, 400); next(); }); },
    function (next) { req('POST', '/api/pin', json({ pin: '2468' }), function (st) { assert.equal(st, 200); next(); }); },
    function (next) { req('GET', '/api/tv', {}, function (st) { assert.equal(st, 401); next(); }); },
    function (next) { req('GET', '/api/tv', { headers: { 'X-Lightkeeper-Pin': '2468' } }, function (st) { assert.equal(st, 200); next(); }); },
    function (next) {
      var n = 0;
      (function wrong() {
        req('GET', '/api/tv', { headers: { 'X-Lightkeeper-Pin': '0000' } }, function (st, j) {
          if (++n < 5) return wrong();
          req('GET', '/api/tv', { headers: { 'X-Lightkeeper-Pin': '2468' } }, function (st2, j2) {
            assert.equal(st2, 401); assert.equal(j2.error, 'locked'); next(); // even the right PIN waits a minute
          });
        });
      })();
    },
    function (next) {
      var saved = JSON.parse(fs.readFileSync(path.join(env.LIGHTKEEPER_DATA, 'config.json'), 'utf8'));
      assert.ok(/^[0-9a-f]{64}$/.test(saved.pin.hash) && JSON.stringify(saved).indexOf('2468') === -1, 'the PIN is kept hashed');
      next();
    },
    // The Home has no PIN: its open apps answer even while the page is locked.
    function (next) { req('GET', '/api/open', { headers: { Origin: 'null' } }, function (st, j) { assert.equal(st, 200); assert.deepEqual(j.apps, []); next(); }); }
  ];
  function run(i) {
    if (i === steps.length) {
      child.removeAllListeners('exit');
      child.kill();
      return batchChecks(function () { portChecks(function () { updateChecks(function () { migrationChecks(function () { inputChecks(function () { haChecks(function () { remoteChecks(function () { everyChecks(function () { hookChecks(function () { videoChecks(function () { console.log('check: all good'); }); }); }); }); }); }); }); }); }); });
    }
    steps[i](function () { run(i + 1); });
  }
  child.on('exit', function (code) { if (code) { console.error('server exited ' + code); process.exit(1); } });
  setTimeout(function () { run(0); }, 700); // a moment to start listening
}

// Several pictures at once: the settings page's own code for it, with its api() and status(), in a stand-in
// for the browser and against the server. The stand-in gives the files chosen, each picture resized (bytes
// the check picks, or none for a file that is no picture) and the requests, and notes what the page does.
function batchChecks(done) {
  var PORT = 18890, benv = {}, dfFree = path.join(tmp, 'df-free'), logged = '';
  Object.keys(process.env).forEach(function (k) { benv[k] = process.env[k]; });
  benv.LIGHTKEEPER_PORT = String(PORT);
  benv.LIGHTKEEPER_DATA = path.join(tmp, 'data-batch');
  benv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-batch');
  benv.LIGHTKEEPER_SESSION = path.join(tmp, 'session-batch');
  benv.LIGHTKEEPER_OWN = path.join(tmp, 'own-batch');
  var child = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'service', 'server.js')], { env: benv, stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.on('data', function (d) { logged += d; });
  child.on('exit', function (code) { console.error(logged); assert.fail('server exited ' + code); });
  var night = fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'night.jpg')), dawn = fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', 'dawn.jpg'));
  function pic(name, bytes, type) { return { name: name, type: type === undefined ? 'image/jpeg' : type, bytes: bytes }; }
  function cut(from, to) {
    var a = paginaImpostazioni.indexOf(from), b = paginaImpostazioni.indexOf(to, a);
    assert.ok(a !== -1 && b !== -1, from);
    return paginaImpostazioni.slice(a, b);
  }
  // What the page did, in order; the questions it asked and their answer; and the work it waits for: when
  // none is left, it has finished with the files chosen.
  var did = [], asked = [], yes = true, down = false, flying = 0, busy = 0, ended = null;
  function during(run) {
    busy++;
    return function () { run.apply(null, arguments); if (!--busy && ended) { var cb = ended; ended = null; cb(); } };
  }
  // The page's code in a browser of its own: one where a folder can be chosen, or one where it cannot.
  function browser(folders) {
    var els = {}, b = {
      pin: '', MIEI: {}, thumbed: {}, cfg: null, setTimeout: function () { did.push('fades'); }, clearTimeout: function () {},
      $: function (id) {
        if (!els[id]) {
          els[id] = { id: id, style: {}, hidden: /^(choose-dir|bg-sent|lock)$/.test(id), files: [], focus: function () {}, click: function () { did.push('click ' + id); } };
          // An input emptied loses its files, in the same list: as in a browser.
          Object.defineProperty(els[id], 'value', { set: function () { els[id].files.length = 0; } });
          if (id === 'dir' && folders) els[id].webkitdirectory = true;
        }
        return els[id];
      },
      document: { querySelector: function () { return { value: '1920' }; } },
      localStorage: { setItem: function (k, v) { did.push(k + ' ' + v); } },
      window: { confirm: function (q) { asked.push(q); return yes; } },
      renderBg: function () { did.push('renderBg'); }, renderVideo: function () { did.push('renderVideo'); }, preview: function () { did.push('preview'); }, space: function () { did.push('space'); },
      XMLHttpRequest: function () {
        var x = this, headers = {};
        x.upload = {};
        x.open = function (m, u) { x.m = m; x.u = u; };
        x.setRequestHeader = function (k, v) { headers[k] = v; };
        x.send = function (body) {
          did.push(x.m + ' ' + x.u.replace(/my-[0-9a-f]{8}/, 'ID') + (body ? ' ' + body.length : ''));
          assert.equal(flying++, 0, 'one request at a time');
          if (body) headers['Content-Length'] = Buffer.byteLength(body); // as a browser does
          if (down) return setImmediate(during(function () { flying--; x.onerror(); })); // the TV does not answer
          req(x.m, x.u, { port: PORT, headers: headers, body: body }, during(function (st, j, h, raw) {
            flying--;
            if (x.upload.onprogress) x.upload.onprogress({ lengthComputable: true, loaded: 1, total: 1 });
            x.status = st; x.responseText = String(raw); x.onload();
          }));
        };
      }
    };
    vm.createContext(b);
    [['var T = {', 'var ICON = {'], ['function api(', 'function save('], ['function mb(', 'function space('],
      ['function toBlob(', "$('random-bg').onchange"], ['function showLock(', "$('lock-form').onsubmit"]].forEach(function (c, i) {
      vm.runInContext(cut(c[0], c[1]) + (i ? '' : '\nvar t = T.en;'), b);
    });
    var status = b.status;
    b.status = function (text, err) { did.push('status ' + text + (err ? ' !' : '')); status(text, err); };
    // In place of the canvas: the bytes in a moment and, before that, what the check wants done meanwhile.
    b.resize = function (f, width, cb) {
      var meanwhile = f.meanwhile;
      did.push('resize ' + f.name + ' ' + width);
      f.meanwhile = null;
      if (meanwhile) meanwhile();
      setImmediate(during(function () { cb(f.bytes && (width === 384 ? thumbJpeg : f.bytes)); }));
    };
    return b;
  }
  var page = browser(true);
  function pick(id, files, then) {
    ended = then;
    page.$(id).files = files;
    page.$(id).onchange();
    if (!busy) { ended = null; then(); } // nothing sent, nothing to wait for
  }
  function config(cb) { req('GET', '/api/config', { port: PORT, headers: { 'X-Lightkeeper-Pin': page.pin } }, function (st, j) { assert.equal(st, 200); cb(j); }); }
  // A picture that is added: sent, shown, then its small copy; the status keeps its words until it is saved.
  function goes(words, name, bytes) {
    return ['status ' + words, 'resize ' + name + ' 1920', 'POST /api/background ' + bytes, 'status ' + words + '100%', 'renderBg', 'preview',
      'resize ' + name + ' 384', 'POST /api/background/thumb?id=ID ' + thumbJpeg.length, 'status ' + words + '100%', 'status Saved', 'fades', 'renderBg', 'space'];
  }
  // One file alone is what the page did up to 1.1.1, step for step, and #bg-sent stays out of sight.
  var ONE = 'Sending the picture… ';
  function alone(f, after, next) {
    did = [];
    pick('file', [f], function () {
      assert.deepEqual(did, ['size 1920'].concat(after));
      assert.equal(page.$('bg-sent').hidden, true);
      next();
    });
  }
  function note(text, cls) {
    var el = page.$('bg-sent');
    assert.equal(el.textContent, text); assert.equal(el.className, cls); assert.equal(el.hidden, false);
  }
  var NO_SPACE = 'Not saved: the TV would have less than 64 MB free. Remove a picture first.', short = String(64 * 1024 + 100); // room for night or dawn, not godrevy
  var steps = [
    function (next) { alone(pic('a.jpg', night), goes(ONE, 'a.jpg', night.length), function () {
      assert.equal(page.$('status').textContent, 'Saved'); assert.equal(page.$('status').className, '');
      config(function (c) { assert.deepEqual(c.background, { custom: true, id: c.mine[0], rev: 1 }); assert.equal(c.mine.length, 1); next(); });
    }); },
    function (next) { alone(pic('notes.txt'), ['status ' + ONE, 'resize notes.txt 1920', 'status This browser cannot open that file as a picture. !'], next); },
    function (next) { alone(pic('b.gif', 'GIF89a not a jpeg'), ['status ' + ONE, 'resize b.gif 1920', 'POST /api/background 17', 'status ' + ONE + '100%',
      'status Not saved: a JPEG up to 3840 × 2160 is expected !'], next); },
    function (next) {
      fs.writeFileSync(dfFree, short);
      alone(pic('big.jpg', jpeg), ['status ' + ONE, 'resize big.jpg 1920', 'POST /api/background ' + jpeg.length, 'status ' + ONE + '100%', 'status ' + NO_SPACE + ' !'], function () {
        fs.writeFileSync(dfFree, '10485760');
        config(function (c) { assert.equal(c.mine.length, 1); next(); });
      });
    },
    // Four, with one that is no picture and one the TV refuses in the middle: the others go all the same, one
    // request at a time; the status says which one it is and does not fade; the end says how many, and which not.
    function (next) {
      did = [];
      pick('file', [pic('a.jpg', night), pic('notes.txt'), pic('b.gif', 'GIF89a not a jpeg'), pic('c.jpg', dawn)], function () {
        assert.deepEqual(did, ['size 1920'].concat(goes('Sending 1 of 4… ', 'a.jpg', night.length),
          ['status Sending 2 of 4… ', 'resize notes.txt 1920', 'status Sending 3 of 4… ', 'resize b.gif 1920', 'POST /api/background 17', 'status Sending 3 of 4… 100%'],
          goes('Sending 4 of 4… ', 'c.jpg', dawn.length), ['status Saved', 'fades']));
        note('2 of 4 pictures added.\nnotes.txt: This browser cannot open that file as a picture.\nb.gif: Not saved: a JPEG up to 3840 × 2160 is expected', 'note err');
        config(function (c) { assert.equal(c.mine.length, 3); assert.equal(c.background.id, c.mine[2], 'the last one added is the one chosen'); next(); });
      });
    },
    // Out of space at the second of four: the third and fourth, which would have fitted, are never sent.
    function (next) {
      fs.writeFileSync(dfFree, short);
      did = [];
      pick('file', [pic('a.jpg', night), pic('big.jpg', jpeg), pic('c.jpg', dawn), pic('d.jpg', night)], function () {
        fs.writeFileSync(dfFree, '10485760');
        assert.deepEqual(did, ['size 1920'].concat(goes('Sending 1 of 4… ', 'a.jpg', night.length),
          ['status Sending 2 of 4… ', 'resize big.jpg 1920', 'POST /api/background ' + jpeg.length, 'status Sending 2 of 4… 100%', 'status Saved', 'fades']));
        note('1 of 4 pictures added.\nbig.jpg: ' + NO_SPACE + '\n2 not sent.', 'note err');
        config(function (c) { assert.equal(c.mine.length, 4); next(); });
      });
    },
    // The TV stops answering at the first of three: the other two are not sent to wait for the same, two minutes each.
    function (next) {
      var first = pic('a.jpg', night);
      first.meanwhile = function () { down = true; };
      did = [];
      pick('file', [first, pic('c.jpg', dawn), pic('d.jpg', night)], function () {
        down = false;
        assert.deepEqual(did, ['size 1920', 'status Sending 1 of 3… ', 'resize a.jpg 1920', 'POST /api/background ' + night.length, 'status The TV does not answer !', 'status ']);
        note('0 of 3 pictures added.\na.jpg: Not saved: The TV does not answer\n2 not sent.', 'note err');
        config(function (c) { assert.equal(c.mine.length, 4); next(); });
      });
    },
    // A folder: only its pictures, the other files left out without a word. One more chosen while they go waits its turn.
    function (next) {
      var first = pic('a.jpg', night), a = goes('Sending 1 of 3… ', 'a.jpg', night.length);
      first.meanwhile = function () { page.$('file').files = [pic('c.jpg', dawn)]; page.$('file').onchange(); };
      a.splice(0, 2, 'status Sending 1 of 2… ', 'resize a.jpg 1920', 'size 1920');
      did = [];
      pick('dir', [first, pic('.DS_Store', null, ''), pic('notes.txt', null, 'text/plain'), pic('b.png', night, 'image/png')], function () {
        assert.deepEqual(did, ['size 1920'].concat(a, goes('Sending 2 of 3… ', 'b.png', night.length), goes('Sending 3 of 3… ', 'c.jpg', dawn.length), ['status Saved', 'fades']));
        note('3 of 3 pictures added.', 'note');
        next();
      });
    },
    // Over fifty: asked first, with how many. No: nothing is done. Yes: they go, here none of them a picture.
    // Fifty are not asked about; nor a folder of fifty-one files with no picture among them, which does nothing.
    function (next) {
      var crowd = [];
      while (crowd.length < 51) crowd.push(pic('n' + crowd.length + '.txt', null, ''));
      yes = false; did = [];
      pick('file', crowd.slice(), function () {
        assert.deepEqual(asked, ['Send 51 pictures to the TV?']); assert.deepEqual(did, []);
        yes = true;
        pick('file', crowd.slice(), function () {
          var lines = page.$('bg-sent').textContent.split('\n');
          assert.equal(lines.length, 52); assert.equal(lines[0], '0 of 51 pictures added.'); assert.equal(lines[51], 'n50.txt: This browser cannot open that file as a picture.');
          assert.equal(page.$('status').textContent, ''); assert.equal(asked.length, 2);
          pick('file', crowd.slice(1), function () {
            assert.equal(page.$('bg-sent').textContent.split('\n')[0], '0 of 50 pictures added.');
            did = [];
            pick('dir', crowd.slice(), function () { assert.equal(asked.length, 2); assert.deepEqual(did, []); next(); });
          });
        });
      });
    },
    // The folder's button: there only where the browser can give a folder, and opened from the keyboard as the other.
    function (next) {
      assert.equal(page.$('choose-dir').hidden, false); assert.equal(browser(false).$('choose-dir').hidden, true);
      did = [];
      page.$('choose-dir').onkeydown.call({ htmlFor: 'dir' }, { keyCode: 13, preventDefault: function () {} });
      page.$('choose').onkeydown.call({ htmlFor: 'file' }, { keyCode: 32, preventDefault: function () {} });
      assert.deepEqual(did, ['click dir', 'click file']);
      assert.ok(/<input class="file" type="file" id="file" accept="image\/\*" multiple>\s*<input class="file" type="file" id="dir" webkitdirectory tabindex="-1">/.test(paginaImpostazioni));
      assert.ok(/<label class="btn" for="dir" id="choose-dir" tabindex="0" data-t="chooseDir" hidden>/.test(paginaImpostazioni));
      assert.ok(/<p class="note" id="bg-sent" aria-live="polite" hidden>/.test(paginaImpostazioni));
      next();
    },
    // A PIN set meanwhile: the request that meets the lock never answers, and the pictures after it are let go;
    // once unlocked, a picture goes as any other, not behind them.
    function (next) {
      var o = json({ pin: '2468' });
      o.port = PORT;
      req('POST', '/api/pin', o, function (st) {
        assert.equal(st, 200);
        did = [];
        pick('file', [pic('a.jpg', night), pic('b.jpg', dawn)], function () {
          assert.deepEqual(did, ['size 1920', 'status Sending 1 of 2… ', 'resize a.jpg 1920', 'POST /api/background ' + night.length, 'status Sending 1 of 2… 100%']);
          assert.equal(page.$('lock').hidden, false);
          page.pin = '2468';
          alone(pic('c.jpg', dawn), goes(ONE, 'c.jpg', dawn.length), function () { config(function (c) { assert.equal(c.mine.length, 8); next(); }); });
        });
      });
    }
  ];
  // A video: the room asked before it goes, then sent whole, neither measured nor resized, and not counted as a
  // picture; refused before it goes when there is no room, and with the TV's reason when it is no video.
  steps.push(function (next) {
    function film(name, body) { body.name = name; body.size = body.length; return body; }
    var good = film('v.mp4', Buffer.from('\0\0\0\x18ftypisom and the rest')), GOING = 'Sending the video… ', ASK = ['status ' + GOING, 'GET /api/video'];
    function one(f, after, cb) { did = []; pick('video-file', [f], function () { assert.deepEqual(did, ASK.concat(after)); assert.equal(page.$('bg-sent').hidden, true); cb(); }); }
    one(good, ['POST /api/video ' + good.length, 'status ' + GOING + '100%', 'status Saved', 'fades', 'renderVideo'], function () {
      one(film('x.mp4', Buffer.from('not a video')), ['POST /api/video 11', 'status ' + GOING + '100%', 'status Not saved: an MP4 or MOV video is expected !'], function () {
        fs.writeFileSync(dfFree, String(64 * 1024));
        one(good, ['status Not saved: the TV would have less than 64 MB free. Choose a smaller video, or remove the one there first. !'], function () {
          fs.writeFileSync(dfFree, '10485760');
          did = [];
          var first = pic('a.jpg', night);
          first.meanwhile = function () { page.$('video-file').files = [good]; page.$('video-file').onchange(); };
          page.$('bg-sent').hidden = true;
          pick('file', [first], function () {
            assert.equal(did.filter(function (d) { return d === 'status Sending 2 of 2… '; }).length, 1); assert.equal(did.pop(), 'renderVideo');
            assert.equal(page.$('bg-sent').hidden, true);
            config(function (c) { assert.equal(c.video.bytes, good.length); assert.equal(c.videoBackground, false); req('DELETE', '/api/background?id=' + c.mine[8], { port: PORT, headers: { 'X-Lightkeeper-Pin': page.pin } }, function () { next(); }); });
          });
        });
      });
    });
  });
  // The crop chosen picture by picture, after the checks above, which are as they were: they ran with its switch
  // off, on a page that has it. For it the stand-in gains what the page asks of a browser: the size of a picture,
  // from an Image given an object URL, each URL counted until it is let go; a slider that keeps its value; and a
  // resize() that notes the place it is given, when it is given one.
  var live = [], made = {}, $0 = page.$, resize0 = page.resize, slider = { id: 'crop-pos', focus: function () { did.push('focus crop-pos'); } };
  function shaped(name, w, h, bytes) { var f = pic(name, bytes || night); f.shape = [w, h]; return f; }
  // Send and Leave it out give the focus back to Add a picture, as the block they are in goes: counted here.
  var back = 0;
  $0('choose').focus = function () { back++; };
  function Picture() {
    var img = this;
    Object.defineProperty(img, 'src', { set: function (u) {
      var f = made[u], meanwhile = f.reading;
      did.push('measure ' + f.name);
      f.reading = null;
      if (meanwhile) meanwhile();
      setImmediate(during(function () {
        if (!f.shape) return img.onerror();
        img.naturalWidth = f.shape[0]; img.naturalHeight = f.shape[1];
        img.onload();
      }));
    } });
  }
  // The block as it shows a picture: its name, the two ends, the picture in the 16:9 box, the slider in the
  // middle, and the status that waits without fading. And as it is when gone, its URL let go.
  var WAIT = 'Waiting for the crop…', ASKED = ['focus crop-pos', 'status ' + WAIT];
  function block(name, from, to) {
    assert.equal(page.$('crop-box').hidden, false); assert.equal(page.$('crop-name').textContent, name);
    assert.deepEqual([page.$('crop-from').textContent, page.$('crop-to').textContent], [from, to]);
    assert.equal(live.length, 1); assert.equal(page.$('crop-view').style.backgroundImage, 'url(' + live[0] + ')');
    assert.equal(slider.value, 50); assert.equal(page.$('crop-view').style.backgroundPosition, '50% 50%');
    assert.equal(page.$('status').textContent, WAIT); assert.equal(page.$('status').className, '');
  }
  function closed() { assert.equal(page.$('crop-box').hidden, true); assert.equal(page.$('crop-view').style.backgroundImage, ''); assert.deepEqual(live, []); }
  function slide(v) { slider.value = String(v); slider.oninput(); assert.equal(page.$('crop-view').style.backgroundPosition, v + '% ' + v + '%'); }
  function press(id, then) { ended = then; page.$(id).onclick(); if (!busy) { ended = null; then(); } }
  // A picture's steps, each resize() given the place p.
  function at(p, list) { var out = []; list.forEach(function (d) { if (/^resize /.test(d)) out.push('at ' + p); out.push(d); }); return out; }
  // resize()'s own lines up to 1.1.1 and the several pictures at once: the part kept, around the middle.
  function before(sw, sh) {
    var sx = 0, sy = 0;
    if (sw / sh > 16 / 9) { var nw = Math.round(sh * 16 / 9); sx = Math.round((sw - nw) / 2); sw = nw; }
    else { var nh = Math.round(sw * 9 / 16); sy = Math.round((sh - nh) / 2); sh = nh; }
    return [sx, sy, sw, sh];
  }
  function kept(w, h, p) { var b = page.cropBox(w, h, p); return [b.sx, b.sy, b.sw, b.sh]; }
  steps.push(
    // The part kept, without a canvas. With no place given, and at 0.5, it is the one the page cut before, for
    // sizes of every shape; at 0 and at 1 it touches the two ends. A picture is asked about only when a
    // hundredth of its side or more would go: 16:9 and what is as good as 16:9 are not.
    function (next) {
      for (var w = 1; w <= 6000; w += 53) {
        for (var h = 1; h <= 6000; h += 47) {
          var was = before(w, h), first = kept(w, h, 0), last = kept(w, h, 1);
          assert.deepEqual(kept(w, h), was, w + ' x ' + h); assert.deepEqual(kept(w, h, 0.5), was, w + ' x ' + h);
          assert.deepEqual(first, [0, 0, was[2], was[3]], w + ' x ' + h); assert.deepEqual(last, [w - was[2], h - was[3], was[2], was[3]], w + ' x ' + h);
        }
      }
      assert.deepEqual(kept(3000, 4000, 0.25), [0, 578, 3000, 1688]); assert.deepEqual(kept(3000, 1000, 0.75), [917, 0, 1778, 1000]);
      [[1920, 1080, ''], [3840, 2160, ''], [1366, 768, ''], [1920, 1088, ''], [6000, 3376, ''], [1000, 568, ''], [1000, 569, 'y'], [1795, 1000, ''], [1796, 1000, 'x'],
        [1920, 1200, 'y'], [4000, 3000, 'y'], [1080, 1920, 'y'], [4096, 2160, 'x'], [2560, 1080, 'x'], [3000, 1000, 'x']
      ].forEach(function (c) { assert.equal(page.cropBox(c[0], c[1]).free, c[2], c[0] + ' x ' + c[1]); });
      // resize() itself, with a canvas that only notes what is drawn: the part kept, at the place it is given.
      var drawn = [], b = {
        window: { URL: { createObjectURL: function () { return 'u'; }, revokeObjectURL: function () {} } },
        Image: function () { var img = this; Object.defineProperty(img, 'src', { set: function () { img.naturalWidth = 3000; img.naturalHeight = 4000; img.onload(); } }); },
        document: { createElement: function () { return { getContext: function () { return { drawImage: function () { drawn.push([].slice.call(arguments, 1)); } }; }, toBlob: function (cb) { cb('jpeg'); } }; } }
      };
      vm.createContext(b);
      vm.runInContext(cut('function toBlob(', '// Pictures go to the TV one at a time'), b);
      [[1920], [1920, 0.5], [1920, 0], [384, 0], [3840, 1], [384, 0.25]].forEach(function (c) { b.resize({}, c[0], function (blob) { assert.equal(blob, 'jpeg'); }, c[1]); });
      assert.deepEqual(drawn, [[0, 1156, 3000, 1688, 0, 0, 1920, 1080], [0, 1156, 3000, 1688, 0, 0, 1920, 1080], [0, 0, 3000, 1688, 0, 0, 1920, 1080],
        [0, 0, 3000, 1688, 0, 0, 384, 216], [0, 2312, 3000, 1688, 0, 0, 3840, 2160], [0, 578, 3000, 1688, 0, 0, 384, 216]]);
      next();
    },
    // The switch: off in the page, kept on this device as Size is, and read when the page is drawn. The block:
    // out of sight in the page, with the slider under its own label.
    function (next) {
      did = [];
      page.$('crop').onchange.call({ checked: true }); page.$('crop').onchange.call({ checked: false });
      assert.deepEqual(did, ['crop 1', 'crop ']);
      assert.ok(/\$\('crop'\)\.checked = localStorage\.getItem\('crop'\) === '1';/.test(paginaImpostazioni));
      assert.ok(/<label for="crop"><span data-t="crop">[^<]+<\/span><span class="sub" data-t="cropLede">[^<]+<\/span><\/label>\s*<input type="checkbox" class="switch" id="crop" role="switch">/.test(paginaImpostazioni));
      assert.ok(/<div class="range" id="crop-box" hidden>\s*<label for="crop-pos" data-t="cropPos">[^<]+<\/label>/.test(paginaImpostazioni));
      assert.ok(/<input type="range" id="crop-pos" min="0" max="100" aria-describedby="crop-name">/.test(paginaImpostazioni));
      slider.oninput = $0('crop-pos').oninput;
      page.$ = function (id) { return id === 'crop-pos' ? slider : $0(id); };
      page.resize = function (f, width, cb, p) { if (p !== undefined) did.push('at ' + p); resize0(f, width, cb); };
      page.window.URL = {
        createObjectURL: function (f) { var u = 'blob:' + f.name + '/' + Object.keys(made).length; made[u] = f; live.push(u); return u; },
        revokeObjectURL: function (u) { assert.notEqual(live.indexOf(u), -1, u + ' let go twice'); live.splice(live.indexOf(u), 1); }
      };
      page.Image = Picture;
      page.$('crop-box').hidden = true; // as in the page
      next();
    },
    // Off, a picture that is not 16:9 goes as it always did: not measured, not asked about, no place given.
    function (next) { alone(shaped('tall.jpg', 3000, 4000), goes(ONE, 'tall.jpg', night.length), function () { closed(); config(function (c) { assert.equal(c.mine.length, 9); next(); }); }); },
    // On, a tall one waits in the block: Top and Bottom, the slider in the middle and the focus on it. Moved to
    // the top and sent, the picture and its small copy are both cut there, and the block is gone.
    function (next) {
      page.$('crop').checked = true;
      did = [];
      pick('file', [shaped('tall.jpg', 3000, 4000)], function () {
        assert.deepEqual(did, ['size 1920', 'measure tall.jpg'].concat(ASKED));
        block('tall.jpg', 'Top', 'Bottom');
        slide(0);
        did = [];
        press('crop-send', function () {
          assert.deepEqual(did, ['status '].concat(at(0, goes(ONE, 'tall.jpg', night.length))));
          closed(); assert.equal(page.$('bg-sent').hidden, true); assert.equal(back, 1, 'the focus back on Add a picture');
          config(function (c) { assert.equal(c.mine.length, 10); next(); });
        });
      });
    },
    // Left out, alone: nothing is sent and nothing is said, least of all a mistake.
    function (next) {
      did = [];
      pick('file', [shaped('tall.jpg', 3000, 4000)], function () {
        block('tall.jpg', 'Top', 'Bottom');
        did = [];
        press('crop-skip', function () {
          assert.deepEqual(did, ['status ']);
          closed(); assert.equal(page.$('bg-sent').hidden, true); assert.equal(back, 2, 'the focus back on Add a picture');
          assert.equal(page.$('status').textContent, ''); assert.equal(page.$('status').className, '');
          config(function (c) { assert.equal(c.mine.length, 10); next(); });
        });
      });
    },
    // One that is 16:9, or as good as, goes at once, measured and not asked about; a file that is no picture
    // fails as it does with the switch off.
    function (next) {
      alone(shaped('exact.jpg', 3840, 2160), ['measure exact.jpg'].concat(goes(ONE, 'exact.jpg', night.length)), function () {
        alone(shaped('near.jpg', 1920, 1088), ['measure near.jpg'].concat(goes(ONE, 'near.jpg', night.length)), function () {
          alone(pic('notes.txt'), ['measure notes.txt', 'status ' + ONE, 'resize notes.txt 1920', 'status This browser cannot open that file as a picture. !'], function () { closed(); next(); });
        });
      });
    },
    // Three together: a wide one, Left and Right, sent from its right end; one that is 16:9, not asked about;
    // a tall one left out. The block says which of the three it shows, and the end counts the one left out
    // apart, in a line that is no mistake's.
    function (next) {
      did = [];
      pick('file', [shaped('wide.jpg', 3000, 1000), shaped('exact.jpg', 1920, 1080), shaped('tall.jpg', 3000, 4000)], function () {
        assert.deepEqual(did, ['size 1920', 'measure wide.jpg'].concat(ASKED));
        block('wide.jpg · 1 of 3', 'Left', 'Right');
        slide(100);
        did = [];
        press('crop-send', function () {
          assert.deepEqual(did, ['status '].concat(at(1, goes('Sending 1 of 3… ', 'wide.jpg', night.length)),
            ['measure exact.jpg'], goes('Sending 2 of 3… ', 'exact.jpg', night.length), ['measure tall.jpg'], ASKED));
          block('tall.jpg · 3 of 3', 'Top', 'Bottom');
          did = [];
          press('crop-skip', function () {
            assert.deepEqual(did, ['status ', 'status Saved', 'fades']);
            closed(); note('2 of 3 pictures added.\n1 left out.', 'note');
            config(function (c) { assert.equal(c.mine.length, 14); next(); });
          });
        });
      });
    },
    // One left out, then no room at the second of the three after it: the one left out is not among those not sent.
    function (next) {
      fs.writeFileSync(dfFree, short);
      pick('file', [shaped('tall.jpg', 3000, 4000), shaped('big.jpg', 1920, 1080, jpeg), shaped('c.jpg', 1920, 1080), shaped('d.jpg', 1920, 1080)], function () {
        block('tall.jpg · 1 of 4', 'Top', 'Bottom');
        press('crop-skip', function () {
          fs.writeFileSync(dfFree, '10485760');
          closed(); note('0 of 4 pictures added.\nbig.jpg: ' + NO_SPACE + '\n1 left out.\n2 not sent.', 'note err');
          assert.equal(page.$('status').textContent, '');
          next();
        });
      });
    },
    // The switch turned off while the first of three waits: that one is still sent as the block shows it, here
    // left in the middle, and the two after it go as with the switch off, not measured.
    function (next) {
      pick('file', [shaped('a.jpg', 3000, 4000), shaped('b.jpg', 3000, 4000), shaped('c.jpg', 1000, 3000)], function () {
        block('a.jpg · 1 of 3', 'Top', 'Bottom');
        page.$('crop').checked = false;
        did = [];
        press('crop-send', function () {
          assert.deepEqual(did, ['status '].concat(at(0.5, goes('Sending 1 of 3… ', 'a.jpg', night.length)),
            goes('Sending 2 of 3… ', 'b.jpg', night.length), goes('Sending 3 of 3… ', 'c.jpg', night.length), ['status Saved', 'fades']));
          closed(); note('3 of 3 pictures added.', 'note');
          config(function (c) { assert.equal(c.mine.length, 17); next(); });
        });
      });
    },
    // The PIN changed while the first of two waits, and another request of the page's meets the lock: the block
    // goes with the queue, its URL and its words in the status. Once unlocked, a picture is asked about as a
    // first one, and sent from its bottom.
    function (next) {
      page.$('crop').checked = true;
      page.$('lock').hidden = true; // unlocked, since the check of the PIN above
      pick('file', [shaped('a.jpg', 3000, 4000), shaped('b.jpg', 3000, 4000)], function () {
        block('a.jpg · 1 of 2', 'Top', 'Bottom');
        var o = json({ pin: '1357' });
        o.port = PORT; o.headers['X-Lightkeeper-Pin'] = '2468';
        req('POST', '/api/pin', o, function (st) {
          assert.equal(st, 200);
          did = [];
          ended = function () {
            assert.deepEqual(did, ['GET /api/tv', 'status ']);
            assert.equal(page.$('lock').hidden, false); closed();
            page.pin = '1357';
            pick('file', [shaped('again.jpg', 1000, 3000)], function () {
              block('again.jpg', 'Top', 'Bottom');
              slide(100);
              did = [];
              press('crop-send', function () {
                assert.deepEqual(did, ['status '].concat(at(1, goes(ONE, 'again.jpg', night.length))));
                closed(); config(function (c) { assert.equal(c.mine.length, 18); next(); });
              });
            });
          };
          page.api('GET', '/api/tv', null, function () { assert.fail('an answer through the lock'); });
        });
      });
    },
    // The lock while a picture is being measured: no block comes up over a queue let go, and nothing is sent.
    function (next) {
      var first = shaped('late.jpg', 3000, 4000);
      first.reading = function () { page.showLock(''); };
      did = [];
      pick('file', [first, shaped('b.jpg', 3000, 4000)], function () { assert.deepEqual(did, ['size 1920', 'measure late.jpg']); closed(); next(); });
    }
  );
  function run(i) {
    if (i < steps.length) return steps[i](function () { run(i + 1); });
    child.removeAllListeners('exit');
    child.kill();
    done();
  }
  (function up(n) {
    if (/ on port \d+/.test(logged)) return run(0);
    if (!n) { console.error(logged); assert.fail('server not up'); }
    setTimeout(function () { up(n - 1); }, 20);
  })(150);
}

// Another program on the port: the server takes the next one and says so, moves
// when asked, refuses a port in use, and --port sets the next start's.
function portChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js');
  var penv = {};
  Object.keys(process.env).forEach(function (k) { penv[k] = process.env[k]; });
  penv.LIGHTKEEPER_PORT = '18190';
  penv.LIGHTKEEPER_DATA = path.join(tmp, 'data-port');
  penv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-2');
  var blocker = http.createServer().listen(18190, '0.0.0.0', function () {
    var out = '';
    var child = spawn(process.execPath, [server], { env: penv });
    child.stdout.on('data', function (d) { out += d; });
    child.on('exit', function (code) { if (code) { console.error('server exited ' + code + '\n' + out); process.exit(1); } });
    (function wait(n) {
      if (!fs.existsSync(penv.LIGHTKEEPER_PORT_FILE) && n) return setTimeout(function () { wait(n - 1); }, 100);
      assert.equal(fs.readFileSync(penv.LIGHTKEEPER_PORT_FILE, 'utf8').trim(), '18191');
      assert.ok(out.indexOf('on port 18191, as another program has port 18190') !== -1, out);
      req('GET', '/api/config', { port: 18191 }, function (st, j) {
        assert.equal(st, 200); assert.equal(j.port, 18191); assert.equal(j.portTaken, 18190);
        req('POST', '/api/config', { port: 18191, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: 18190 }) }, function (st2, j2) {
          assert.equal(st2, 409); assert.ok(/in use/.test(j2.error));
          req('POST', '/api/config', { port: 18191, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: 18195 }) }, function (st3, j3) {
            assert.equal(st3, 200); assert.equal(j3.config.port, 18195); assert.equal(j3.config.portTaken, 0);
            assert.equal(fs.readFileSync(penv.LIGHTKEEPER_PORT_FILE, 'utf8').trim(), '18195');
            assert.equal(JSON.parse(fs.readFileSync(path.join(penv.LIGHTKEEPER_DATA, 'config.json'), 'utf8')).port, 18195);
            req('GET', '/api/config', { port: 18195 }, function (st4) {
              assert.equal(st4, 200);
              req('GET', '/api/config', { port: 18191 }, function (st5) {
                assert.equal(st5, 200); // the old port, for a minute
                req('POST', '/api/config', { port: 18195, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: 18191 }) }, function (st6, j6) {
                assert.equal(st6, 200, 'back to the port just left'); assert.equal(j6.config.port, 18191);
                child.removeAllListeners('exit');
                child.kill();
                blocker.close();
                var bad = spawn(process.execPath, [server, '--port', '80'], { env: penv });
                bad.on('exit', function (code) {
                  assert.equal(code, 2);
                  spawn(process.execPath, [server, '--port', '18196'], { env: penv }).on('exit', function (code2) {
                    assert.equal(code2, 0);
                    assert.equal(JSON.parse(fs.readFileSync(path.join(penv.LIGHTKEEPER_DATA, 'config.json'), 'utf8')).port, 18196);
                    done();
                  });
                });
                });
              });
            });
          });
        });
      });
    })(40);
  });
}

// The update, end to end against a manifest and a package served as files: a manifest
// that cannot be read, no downgrade, a package whose sha256 does not match (nothing is
// installed), then the right one, handed to the updater with its version.
function updateChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js');
  var dir = path.join(tmp, 'release'), data = path.join(tmp, 'data-update'), work = path.join(tmp, 'update-work');
  [dir, data, work].forEach(function (d) { fs.mkdirSync(d); });
  var marker = path.join(tmp, 'updater-ran');
  var updater = path.join(tmp, 'fake-updater.sh');
  fs.writeFileSync(updater, 'echo "$1 $2" > ' + marker + '\n');
  var ipk = path.join(dir, 'io.github.chiotas.lightkeeper_99.0.0_all.ipk');
  fs.writeFileSync(ipk, 'a package');
  var sha = require('crypto').createHash('sha256').update('a package').digest('hex');
  var manifestFile = path.join(dir, 'lightkeeper.manifest.json');
  function manifest(o) { fs.writeFileSync(manifestFile, typeof o === 'string' ? o : JSON.stringify(o)); }
  var good = { version: '99.0.0', ipkUrl: 'file://' + ipk, ipkHash: { sha256: sha }, ipkSize: 9 };
  fs.writeFileSync(path.join(data, 'update-test.json'), JSON.stringify({ manifest: 'file://' + manifestFile }));
  var uenv = {};
  Object.keys(process.env).forEach(function (k) { uenv[k] = process.env[k]; });
  uenv.LIGHTKEEPER_PORT = '18390';
  uenv.LIGHTKEEPER_DATA = data;
  uenv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-3');
  uenv.LIGHTKEEPER_UPDATE_DIR = work;
  uenv.LIGHTKEEPER_UPDATER = updater;
  uenv.LIGHTKEEPER_CURL = '/usr/bin/curl';
  var post = { port: 18390, headers: { 'Content-Type': 'application/json' }, body: '{}' };
  manifest('<html>not a manifest</html>');
  var child = spawn(process.execPath, [server], { env: uenv });
  child.on('exit', function (code) { if (code) { console.error('update server exited ' + code); process.exit(1); } });
  setTimeout(function () {
    req('GET', '/api/update', { port: 18390 }, function (st, j) {
      assert.equal(st, 200); assert.equal(j.test, true); assert.equal(j.available, false); assert.ok(/not readable/.test(j.error), j.error);
      manifest({ version: '0.0.1', ipkUrl: 'file://' + ipk, ipkHash: { sha256: sha }, ipkSize: 9 });
      req('POST', '/api/update', post, function (st2, j2) {
        assert.equal(st2, 409); assert.ok(/already the latest/.test(j2.error), j2.error);
        manifest({ version: '99.0.0', ipkUrl: 'file://' + ipk, ipkHash: { sha256: new Array(65).join('c') }, ipkSize: 9 });
        req('POST', '/api/update', post, function (st3, j3) {
          assert.equal(st3, 409); assert.ok(/sha256/.test(j3.error), j3.error);
          assert.ok(!fs.existsSync(marker), 'nothing installed');
          assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'update.json'), 'utf8')).state, 'failed');
          manifest(good);
          req('POST', '/api/update', post, function (st4, j4) {
            assert.equal(st4, 200); assert.equal(j4.installing, '99.0.0');
            setTimeout(function () {
              assert.equal(fs.readFileSync(marker, 'utf8').trim(), path.join(work, 'lightkeeper-update.ipk') + ' 99.0.0');
              assert.equal(fs.readFileSync(path.join(work, 'lightkeeper-update.ipk'), 'utf8'), 'a package');
              req('GET', '/api/update', { port: 18390 }, function (st5, j5) {
                assert.equal(j5.status.state, 'installing'); assert.equal(j5.status.version, '99.0.0');
                // Another manifest to read: not the one kept from before.
                var other = path.join(dir, 'other.manifest.json');
                fs.writeFileSync(other, JSON.stringify({ version: '98.0.0', ipkUrl: 'file://' + ipk, ipkHash: { sha256: sha }, ipkSize: 9 }));
                fs.writeFileSync(path.join(data, 'update-test.json'), JSON.stringify({ manifest: 'file://' + other }));
                req('GET', '/api/update', { port: 18390 }, function (st6, j6) {
                  assert.equal(j6.latest, '98.0.0');
                  // A web page tile saved with its address.
                  var tiles = { tiles: [{ id: 'web.k3x9', title: 'Meteo', url: 'https://www.meteo.it/' }] };
                  req('POST', '/api/config', { port: 18390, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tiles) }, function (st7) {
                  assert.equal(st7, 200);
                  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).tiles, tiles.tiles);
                  child.removeAllListeners('exit');
                  child.kill();
                  done();
                  });
                });
              });
            }, 500);
          });
        });
      });
    });
  }, 700);
}

// 1.0.7's one picture, background.jpg, chosen: at start it becomes the first of the
// list, still chosen, the same bytes under /background.jpg, the old file gone.
function migrationChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js');
  var data = path.join(tmp, 'data-migration');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'background.jpg'), jpeg);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ preset: 'night', background: { custom: true, rev: 3 }, tiles: [] }, null, 2));
  var menv = {};
  Object.keys(process.env).forEach(function (k) { menv[k] = process.env[k]; });
  menv.LIGHTKEEPER_PORT = '18490';
  menv.LIGHTKEEPER_DATA = data;
  menv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-4');
  // The copies for the Home: what is not the chosen picture goes, a copy cut short by a power cut too.
  menv.LIGHTKEEPER_OWN = path.join(tmp, 'own-migration');
  fs.mkdirSync(menv.LIGHTKEEPER_OWN);
  fs.writeFileSync(path.join(menv.LIGHTKEEPER_OWN, 'my-00000000.jpg'), 'gone since');
  fs.writeFileSync(path.join(menv.LIGHTKEEPER_OWN, 'my-00000001.jpg.tmp'), 'half');
  var child = spawn(process.execPath, [server], { env: menv });
  child.on('exit', function (code) { if (code) { console.error('migration server exited ' + code); process.exit(1); } });
  setTimeout(function () {
    req('GET', '/api/config', { port: 18490 }, function (st, j) {
      assert.equal(st, 200);
      assert.equal(j.mine.length, 1); assert.ok(/^my-[0-9a-f]{8}$/.test(j.mine[0]));
      assert.deepEqual(j.background, { custom: true, id: j.mine[0], rev: 3 }); assert.equal(j.preset, 'night');
      assert.ok(!fs.existsSync(path.join(data, 'background.jpg')));
      assert.deepEqual(fs.readFileSync(path.join(data, 'backgrounds', j.mine[0] + '.jpg')), jpeg);
      req('GET', '/background.jpg', { port: 18490 }, function (st2, j2, h2, raw) {
        assert.deepEqual(raw, jpeg);
        owned([j.mine[0]], function () {
          child.removeAllListeners('exit');
          child.kill();
          // An update empties the app's folder: the next start makes the copy again.
          fs.readdirSync(menv.LIGHTKEEPER_OWN).forEach(function (f) { fs.unlinkSync(path.join(menv.LIGHTKEEPER_OWN, f)); });
          fs.rmdirSync(menv.LIGHTKEEPER_OWN);
          child = spawn(process.execPath, [server], { env: menv });
          owned([j.mine[0]], function () {
            child.kill();
            done();
          }, menv.LIGHTKEEPER_OWN, data);
        }, menv.LIGHTKEEPER_OWN, data);
      });
    });
  }, 700);
}

// Lightkeeper among the TV's inputs. Off by default, eim is never asked to add or take out, by
// every check before this one and by --uninstall. On, it is added the way Hearth does it and listed;
// off again, taken out. Refused, with an error or by not listing it, the switch stays off and nothing
// is left in eim. While on, a start puts it back when it is gone, as an update might leave it, and
// turns the switch off when the TV refuses it then. --uninstall takes it out before the app goes.
function inputChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js');
  var inputs = path.join(FAKE, 'inputs'), refuse = path.join(FAKE, 'refuse-input'), calls = path.join(FAKE, 'calls.log');
  var ienv = {};
  Object.keys(process.env).forEach(function (k) { ienv[k] = process.env[k]; });
  ienv.LIGHTKEEPER_PORT = '18590';
  ienv.LIGHTKEEPER_DATA = path.join(tmp, 'data-input');
  ienv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-5');
  ienv.LIGHTKEEPER_HOOK = path.join(tmp, 'hook-input');
  ienv.LIGHTKEEPER_OWN = path.join(tmp, 'own-input');
  var saved = function () { return JSON.parse(fs.readFileSync(path.join(ienv.LIGHTKEEPER_DATA, 'config.json'), 'utf8')); };
  var listed = function () { try { return fs.readFileSync(inputs, 'utf8').split('\n').indexOf(LK) !== -1; } catch (e) { return false; } };
  var eim = function () { return fs.readFileSync(calls, 'utf8').split('\n').filter(function (l) { return /eim\/(addDevice|deleteDevice)/.test(l); }); };
  var set = function (on, cb) { req('POST', '/api/config', { port: 18590, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tvInput: on }) }, cb); };
  function start(cb) {
    var child = spawn(process.execPath, [server], { env: ienv });
    child.on('exit', function (code) { if (code) { console.error('input server exited ' + code); process.exit(1); } });
    // Listening once it has written its port.
    (function wait(n) { setTimeout(function () { if (fs.existsSync(ienv.LIGHTKEEPER_PORT_FILE) || !n) cb(child); else wait(n - 1); }, 100); })(40);
  }
  function stop(child) { child.removeAllListeners('exit'); child.kill(); try { fs.unlinkSync(ienv.LIGHTKEEPER_PORT_FILE); } catch (e) {} }
  function uninstall() { require('child_process').execFileSync(process.execPath, [server, '--uninstall'], { env: ienv }); }
  // A start's own check, done when the TV has been asked: polled, as it runs after the server listens.
  function until(test, cb) { (function poll(n) { if (test() || !n) return cb(); setTimeout(function () { poll(n - 1); }, 100); })(40); }

  assert.deepEqual(eim(), [], 'eim asked while the switch was off');
  start(function (a) {
    req('GET', '/api/config', { port: 18590 }, function (st, j) {
      assert.equal(st, 200); assert.equal(j.tvInput, false); assert.equal(j.inputStatus, 'off');
      set(true, function (st1, j1) {
        assert.equal(st1, 200); assert.equal(j1.config.tvInput, true); assert.equal(j1.config.inputStatus, 'active');
        assert.ok(listed()); assert.equal(saved().tvInput, true);
        assert.deepEqual(JSON.parse(eim()[0].replace(/^\S+ /, '')),
          { appId: LK, pigImage: '', mvpdIcon: '', label: 'Lightkeeper', description: 'Lightkeeper home screen' });
        set(false, function (st2, j2) {
          assert.equal(st2, 200); assert.equal(j2.config.tvInput, false); assert.equal(j2.config.inputStatus, 'off');
          assert.ok(!listed()); assert.ok(/deleteDevice/.test(eim().pop()));
          fs.writeFileSync(refuse, '');
          set(true, function (st3, j3) {
            assert.equal(st3, 200); assert.equal(j3.config.tvInput, false); assert.equal(j3.config.inputStatus, 'refused');
            assert.ok(!listed()); assert.equal(saved().tvInput, false);
            fs.writeFileSync(refuse, 'quietly');
            set(true, function (st4, j4) {
              assert.equal(j4.config.tvInput, false); assert.equal(j4.config.inputStatus, 'refused');
              assert.ok(!listed()); assert.ok(/deleteDevice/.test(eim().pop()), 'taken out after an add the TV did not list');
              fs.unlinkSync(refuse);
              set(true, function (st5, j5) {
                assert.equal(j5.config.inputStatus, 'active'); assert.ok(listed());
                stop(a);
                fs.writeFileSync(inputs, ''); // gone, as an update might leave it
                var before = eim().length;
                start(function (b) {
                  until(function () { return listed(); }, function () {
                    assert.ok(listed(), 'put back at the start'); assert.equal(eim().length, before + 1);
                    stop(b);
                    before = eim().length;
                    start(function (c) { // there already: eim is not asked again
                      setTimeout(function () {
                        assert.equal(eim().length, before);
                        stop(c);
                        fs.writeFileSync(inputs, '');
                        fs.writeFileSync(refuse, '');
                        start(function (d) {
                          until(function () { return saved().tvInput === false; }, function () {
                            req('GET', '/api/config', { port: 18590 }, function (st6, j6) {
                              assert.equal(j6.tvInput, false); assert.equal(j6.inputStatus, 'refused'); assert.ok(!listed());
                              stop(d);
                              fs.unlinkSync(refuse);
                              // --uninstall: taken out while on; eim not asked while off.
                              fs.writeFileSync(path.join(ienv.LIGHTKEEPER_DATA, 'config.json'), JSON.stringify({ tvInput: true }));
                              fs.writeFileSync(inputs, LK + '\n');
                              fs.mkdirSync(ienv.LIGHTKEEPER_OWN);
                              fs.writeFileSync(path.join(ienv.LIGHTKEEPER_OWN, 'my-00000000.jpg'), '');
                              uninstall();
                              assert.ok(!listed()); assert.ok(/deleteDevice/.test(eim().pop()));
                              assert.ok(!fs.existsSync(ienv.LIGHTKEEPER_DATA));
                              assert.ok(!fs.existsSync(ienv.LIGHTKEEPER_OWN), 'the copies for the Home go with the settings');
                              assert.ok(/appInstallService\/dev\/remove/.test(fs.readFileSync(calls, 'utf8')));
                              fs.mkdirSync(ienv.LIGHTKEEPER_DATA);
                              fs.writeFileSync(path.join(ienv.LIGHTKEEPER_DATA, 'config.json'), JSON.stringify({ tvInput: false }));
                              before = eim().length;
                              uninstall();
                              assert.equal(eim().length, before, 'eim asked by --uninstall with the switch off');
                              done();
                            });
                          });
                        });
                      }, 700);
                    });
                  });
                });
              });
            });
          });
        });
      });
    });
  });
}

// Home Assistant, against the stand-in in fake-tv/ha.js. Off, nothing is asked of it. A wrong
// token, or an address that does not answer, is not kept. The token never comes back to a page,
// nor goes into the config, the log or curl's command line, and a new address needs it again.
// The Home's values and presses answer the Home only, and press only what a tile has. An HA that
// does not answer gives no values, in time. Off again, its entities and tiles go.
function haChecks(done) {
  // The Home's and the settings' side, from logos.js: which tiles are HA's, their icons, and how a value reads.
  assert.equal(logos.entitaCasa({ id: 'ha.light.sala' }), 'light.sala');
  assert.equal(logos.entitaCasa({ id: 'ha.sensor.patio' }), null, 'a sensor is a value, not a tile');
  assert.equal(logos.entitaCasa({ id: 'netflix' }), null);
  assert.equal(logos.logoDi({ id: 'ha.light.sala', title: 'Sala' }, 'logo'), 'light');
  assert.equal(logos.logoDi({ id: 'ha.input_boolean.x', title: 'X' }, 'icon'), 'toggle');
  assert.equal(logos.logoDi({ id: 'ha.script.saluta', title: 'Saluta' }, 'logo'), 'media');
  assert.equal(logos.logoDi({ id: 'ha.light.sala', title: 'Sala' }, 'text'), '');
  Object.keys(logos.ICONE_VUOTE).forEach(function (n) { assert.ok(logos.ICONE[n], 'an empty ' + n + ' has a full one'); });
  assert.equal(logos.valoreCasa({ s: '21.47', u: '°C' }, true), '21,5\u00a0°C');
  assert.equal(logos.valoreCasa({ s: '21.5', u: '°C' }, false), '21.5\u00a0°C');
  assert.equal(logos.valoreCasa({ s: 'not_home', u: '' }, false), 'not home');
  assert.equal(logos.valoreCasa({ s: 'unavailable' }, false), '\u2014');
  assert.equal(logos.valoreCasa(undefined, false), '\u2014');
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js');
  var TOKEN = 'eyJhbGciOiJIUzI1NiJ9.the-check-s-own.Zm9vYmFy';
  var data = path.join(tmp, 'data-ha'), tokenFile = path.join(data, 'ha-token');
  fs.mkdirSync(data);
  // https: a certificate of the moment, and curl trusting it, which writes down how it was run.
  var cp = require('child_process'), cert = path.join(tmp, 'ha-cert.pem'), key = path.join(tmp, 'ha-key.pem');
  cp.execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  var curlArgs = path.join(tmp, 'curl-args'), curl = path.join(tmp, 'curl-ha');
  fs.writeFileSync(curl, '#!/bin/sh\necho "$@" >> ' + curlArgs + '\nexec /usr/bin/curl --cacert ' + cert + ' "$@"\n', { mode: 493 });
  var ha = require('./fake-tv/ha.js')(18623, TOKEN);
  var has = require('./fake-tv/ha.js')(18643, TOKEN, { key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
  var henv = {};
  Object.keys(process.env).forEach(function (k) { henv[k] = process.env[k]; });
  henv.LIGHTKEEPER_PORT = '18590';
  henv.LIGHTKEEPER_DATA = data;
  henv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-5');
  henv.LIGHTKEEPER_CURL = curl;
  var child = spawn(process.execPath, [server], { env: henv, stdio: ['ignore', 'pipe', 'inherit'] });
  var logged = '';
  child.stdout.on('data', function (d) { logged += d; });
  child.on('exit', function (code) { if (code) { console.error('home assistant server exited ' + code); process.exit(1); } });
  function post(body, origin) {
    var h = { 'Content-Type': 'application/json' };
    if (origin) h.Origin = origin;
    return { port: 18590, headers: h, body: JSON.stringify(body) };
  }
  var home = { port: 18590, headers: { Origin: 'null' } };
  function press(id, origin, type) {
    return { port: 18590, headers: { Origin: origin || 'null', 'Content-Type': type || 'application/json' }, body: JSON.stringify({ id: id }) };
  }
  var LOCAL = 'http://127.0.0.1:18623';
  var steps = [
    function (next) { req('GET', '/api/ha/states', home, function (st, j, h) {
      assert.equal(st, 200); assert.deepEqual(j.states, {}); assert.equal(h['access-control-allow-origin'], 'null');
      req('GET', '/api/config', { port: 18590 }, function (st2, j2) {
        assert.equal(j2.haUrl, null); assert.deepEqual(j2.haShow, []); assert.equal(ha.calls.length, 0, 'off, HA is not asked'); next();
      }); }); },
    function (next) { req('POST', '/api/ha', post({ url: LOCAL, token: 'a-wrong-token-of-the-right-shape' }), function (st, j) {
      assert.equal(st, 502); assert.equal(j.error, 'token'); assert.ok(!fs.existsSync(tokenFile)); next(); }); },
    function (next) { req('POST', '/api/ha', post({ url: 'http://127.0.0.1:18199', token: TOKEN }), function (st, j) {
      assert.equal(st, 502); assert.equal(j.error, 'no answer'); assert.ok(!fs.existsSync(tokenFile)); next(); }); },
    function (next) { req('POST', '/api/ha', post({ url: 'ftp://127.0.0.1:18123', token: TOKEN }), function (st, j) {
      assert.equal(st, 400); assert.equal(j.error, 'address'); next(); }); },
    function (next) { req('POST', '/api/ha', post({ url: LOCAL, token: TOKEN + '"\nurl = "http://evil.example/' }), function (st, j) {
      assert.equal(st, 400); assert.equal(j.error, 'token'); next(); }); },
    // A page elsewhere cannot set it: the settings' writes are this host's only.
    function (next) { req('POST', '/api/ha', post({ url: LOCAL, token: TOKEN }, 'http://evil.example'), function (st) {
      assert.equal(st, 415); assert.ok(!fs.existsSync(tokenFile)); next(); }); },
    function (next) { req('POST', '/api/ha', post({ url: LOCAL + '/', token: TOKEN }), function (st, j, h, raw) {
      assert.equal(st, 200); assert.equal(j.config.haUrl, LOCAL);
      assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), TOKEN);
      assert.equal(fs.statSync(tokenFile).mode & 511, 384, 'the token file is the server\'s only');
      assert.equal(String(raw).indexOf(TOKEN), -1);
      assert.equal(fs.readFileSync(path.join(data, 'config.json'), 'utf8').indexOf(TOKEN), -1, 'not in the config');
      assert.equal(ha.calls[ha.calls.length - 1].auth, 'Bearer ' + TOKEN); next(); }); },
    // A new address needs the token again: the kept one is never sent anywhere else.
    function (next) { req('POST', '/api/ha', post({ url: 'http://127.0.0.1:18124' }), function (st, j) {
      assert.equal(st, 400); assert.equal(j.error, 'token needed');
      req('POST', '/api/ha', post({ url: LOCAL }), function (st2, j2) { assert.equal(st2, 200); assert.equal(j2.config.haUrl, LOCAL); next(); }); }); },
    function (next) { req('GET', '/api/ha/entities', { port: 18590 }, function (st, j, h, raw) {
      assert.equal(st, 200); assert.equal(String(raw).indexOf(TOKEN), -1);
      var sala = j.entities.filter(function (e) { return e.id === 'light.sala'; })[0];
      assert.deepEqual(sala, { id: 'light.sala', n: 'Luce sala' }, 'names only');
      assert.deepEqual(j.states, {}, 'values only of what the Home shows'); next(); }); },
    function (next) { req('POST', '/api/ha', post({ show: [1, 2, 3, 4, 5].map(function () { return { id: 'sensor.patio' }; }) }), function (st, j) {
      assert.equal(st, 400); assert.equal(j.error, 'invalid: show'); next(); }); },
    function (next) { req('POST', '/api/ha', post({ show: [{ id: 'sensor.patio', name: 'Patio' }, { id: 'binary_sensor.porta', name: '' }] }), function (st, j) {
      assert.equal(st, 200); assert.deepEqual(j.config.haShow, [{ id: 'sensor.patio', name: 'Patio' }, { id: 'binary_sensor.porta', name: '' }]); next(); }); },
    function (next) { req('POST', '/api/config', post({ tiles: [{ id: 'netflix', title: 'Netflix' }, { id: 'ha.light.sala', title: 'Sala' }, { id: 'ha.scene.sera', title: 'Sera' }] }), function (st) {
      assert.equal(st, 200); next(); }); },
    function (next) { req('GET', '/api/ha/states', home, function (st, j) {
      assert.equal(st, 200);
      assert.deepEqual(j.states['sensor.patio'], { s: '21.5', u: '°C', n: 'Patio' });
      assert.equal(j.states['light.sala'].s, 'off'); assert.equal(j.states['binary_sensor.porta'].s, 'unavailable'); assert.ok(j.states['scene.sera']);
      assert.equal(j.states['switch.presa'], undefined, 'only what the Home shows');
      req('GET', '/api/ha/entities', { port: 18590 }, function (st2, j2) {
        assert.deepEqual(Object.keys(j2.states).sort(), ['binary_sensor.porta', 'light.sala', 'scene.sera', 'sensor.patio']); next();
      }); }); },
    // Origins: the Home's file:// page, or a page on the TV's own servers; nothing else.
    function (next) { req('GET', '/api/ha/states', { port: 18590, headers: { Origin: 'http://evil.example' } }, function (st) {
      assert.equal(st, 403);
      req('POST', '/api/ha/press', press('light.sala', 'http://evil.example'), function (st2) {
        assert.equal(st2, 403);
        req('OPTIONS', '/api/ha/press', { port: 18590, headers: { Origin: 'http://evil.example' } }, function (st3) {
          assert.equal(st3, 403);
          req('OPTIONS', '/api/ha/press', { port: 18590, headers: { Origin: 'null' } }, function (st4, j4, h4) {
            assert.equal(st4, 204); assert.equal(h4['access-control-allow-methods'], 'POST');
            req('POST', '/api/ha/press', press('light.sala', 'null', 'text/plain'), function (st5) {
              assert.equal(st5, 415);
              assert.equal(ha.states['light.sala'].state, 'off', 'nothing pressed');
              assert.ok(/home assistant refused: [^\n]*origin http:\/\/evil\.example/.test(logged), 'refusals are logged'); next();
            });
          });
        });
      }); }); },
    function (next) { req('POST', '/api/ha/press', press('light.sala'), function (st, j) {
      assert.equal(st, 200); assert.equal(j.states['light.sala'].s, 'on');
      var c = ha.calls.filter(function (x) { return x.method === 'POST'; }).pop();
      assert.equal(c.url, '/api/services/light/toggle'); assert.deepEqual(JSON.parse(c.body), { entity_id: 'light.sala' });
      req('POST', '/api/ha/press', press('scene.sera'), function (st2) {
        assert.equal(st2, 200);
        assert.equal(ha.calls.filter(function (x) { return x.method === 'POST'; }).pop().url, '/api/services/scene/turn_on'); next();
      }); }); },
    // Only an entity a tile switches: not one beside the clock, not any other.
    function (next) { req('POST', '/api/ha/press', press('switch.presa'), function (st) {
      assert.equal(st, 400);
      req('POST', '/api/ha/press', press('sensor.patio'), function (st2) { assert.equal(st2, 400); assert.equal(ha.states['switch.presa'].state, 'on'); next(); }); }); },
    // https, through curl: the token on its standard input only.
    function (next) { req('POST', '/api/ha', post({ url: 'https://127.0.0.1:18643', token: TOKEN }), function (st, j) {
      assert.equal(st, 200, JSON.stringify(j));
      req('POST', '/api/ha/press', press('light.sala'), function (st2, j2) {
        assert.equal(st2, 200); assert.equal(j2.states['light.sala'].s, 'on'); assert.equal(j2.states['sensor.patio'].u, '°C');
        assert.equal(has.calls.filter(function (x) { return x.method === 'POST'; }).pop().auth, 'Bearer ' + TOKEN);
        var args = fs.readFileSync(curlArgs, 'utf8');
        assert.ok(/-K -/.test(args)); assert.equal(args.indexOf(TOKEN), -1, 'not on curl\'s command line');
        req('POST', '/api/ha', post({ url: LOCAL, token: TOKEN }), function (st3) { assert.equal(st3, 200); next(); });
      }); }); },
    // An HA that connects and does not answer: no values, in HA_TIMEOUT, not later.
    function (next) {
      ha.hang = true;
      var t0 = Date.now(), n = ha.calls.length, left = 2;
      [0, 1].forEach(function () {
        req('GET', '/api/ha/states', home, function (st, j) {
          var ms = Date.now() - t0;
          assert.equal(st, 200); assert.deepEqual(j.states, {}); assert.ok(ms >= 3900 && ms < 6000, ms + ' ms');
          if (--left) return;
          assert.ok(/home assistant: no answer/.test(logged)); ha.hang = false; next();
        });
      });
    },
    // An HA that is off: no values, at once.
    function (next) {
      ha.close();
      var t0 = Date.now();
      req('GET', '/api/ha/states', home, function (st, j) {
        assert.equal(st, 200); assert.deepEqual(j.states, {}); assert.ok(Date.now() - t0 < 1000);
        req('POST', '/api/ha/press', press('light.sala'), function (st2, j2) { assert.equal(st2, 502); assert.equal(j2.error, 'no answer'); next(); });
      });
    },
    function (next) { req('POST', '/api/ha', post({ url: null }), function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.haUrl, null); assert.deepEqual(j.config.haShow, []);
      assert.deepEqual(j.config.tiles, [{ id: 'netflix', title: 'Netflix' }]); assert.ok(!fs.existsSync(tokenFile));
      assert.equal(logged.indexOf(TOKEN), -1, 'not in the log'); next(); }); }
  ];
  function run(i) {
    if (i < steps.length) return steps[i](function () { run(i + 1); });
    child.removeAllListeners('exit');
    child.kill();
    has.close();
    done();
  }
  setTimeout(function () { run(0); }, 700); // a moment to start listening
}

// The Home key read from the remote, on a TV without LG's key filters that says it has webOS 3:
// /proc/bus/input/devices made up, and a FIFO for event1, read by the real cat. A press opens
// Lightkeeper once, the same press again soon after does not; the test logs and opens nothing,
// other keys too; a device that goes and comes back is read again; the key on None reads nothing;
// stopping the server stops its cat.
function remoteChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js'), cp = require('child_process');
  var dir = path.join(tmp, 'remote'), input = path.join(dir, 'input'), devices = path.join(dir, 'devices'), keytest = path.join(dir, 'keytest');
  var bits = /64/.test(process.arch) ? 64 : 32, calls = path.join(FAKE, 'calls.log');
  fs.mkdirSync(dir); fs.mkdirSync(input);
  cp.execFileSync('mkfifo', [path.join(input, 'event1')]);
  fs.writeFileSync(devices, inputDevices(bits));
  var renv = {};
  Object.keys(process.env).forEach(function (k) { renv[k] = process.env[k]; });
  renv.LIGHTKEEPER_PORT = '18690';
  renv.LIGHTKEEPER_DATA = path.join(dir, 'data');
  renv.LIGHTKEEPER_PORT_FILE = path.join(dir, 'port');
  renv.LIGHTKEEPER_KEY_FILTERS = path.join(dir, 'no-key-filters');
  renv.LIGHTKEEPER_INPUT_DEVICES = devices;
  renv.LIGHTKEEPER_DEV_INPUT = input;
  renv.LIGHTKEEPER_KEY_TEST = keytest;
  renv.LIGHTKEEPER_REMOTE_EVERY = '100';
  renv.FAKE_WEBOS = '3.9.3'; // the fake luna-send's sdkVersion
  var child = spawn(process.execPath, [server], { env: renv, stdio: ['ignore', 'pipe', 'inherit'] });
  var logged = '', size = 0, fd = null;
  child.stdout.on('data', function (d) { logged += d; });
  var launches = function () {
    return (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '').split('\n').filter(function (l) { return /applicationManager\/launch .*io\.github\.chiotas\.lightkeeper/.test(l); }).length;
  };
  // The last launch as the TV got it, and the boot hook's own for an app, with this server's config.
  var lastLaunch = function () { return fs.readFileSync(calls, 'utf8').split('\n').filter(function (l) { return /applicationManager\/launch /.test(l); }).pop(); };
  var hookLaunch = function (id) { return cp.execFileSync('sh', [HOOK_SCRIPT, '--launch', id], { env: renv }).toString(); };
  // Waits for the log to match, up to 3 s.
  var until = function (re, cb, n) {
    if (re.test(logged)) return cb();
    if ((n || 0) > 60) { console.error(logged); assert.fail('not logged: ' + re); }
    setTimeout(function () { until(re, cb, (n || 0) + 1); }, 50);
  };
  var press = function (code, value) { return Buffer.concat([inputEvent(size, 1, code, value), SYN(size)]); };
  var write = function (b, cb) { fs.write(fd, b, 0, b.length, null, function (err) { assert.ifError(err); cb(); }); };
  var cats = function () { try { return cp.execFileSync('pgrep', ['-f', path.join(input, 'event1')]).toString().trim(); } catch (e) { return ''; } };
  var opened;
  var steps = [
    function (next) { until(/remote: reading event1 \(LGE RCU\), events of (16|24) bytes\n/, function () {
      size = +/events of (16|24) bytes/.exec(logged)[1];
      assert.ok(!/a test/.test(logged));
      fs.open(path.join(input, 'event1'), 'w', function (err, f) { assert.ifError(err); fd = f; next(); }); // once cat reads it
    }); },
    function (next) { req('GET', '/api/config', { port: 18690 }, function (st, j) { assert.equal(j.keyStatus, 'reading'); next(); }); },
    function (next) {
      opened = launches();
      write(Buffer.concat([press(773, 1), press(773, 2), press(773, 2), press(773, 0)]), function () {
        until(/remote: Home 773 on event1 \(LGE RCU\): opening Lightkeeper\n/, function () {
          setTimeout(function () { assert.equal(launches(), opened + 1, 'opened once');
            assert.equal(lastLaunch(), 'luna://com.webos.applicationManager/launch {"id":"io.github.chiotas.lightkeeper"}'); // as 1.1.6
            assert.equal(hookLaunch('io.github.chiotas.lightkeeper'), '{"id":"io.github.chiotas.lightkeeper"}\n'); next(); }, 300);
        });
      });
    },
    function (next) { write(press(172, 1), function () { until(/remote: Home 172 on event1 \(LGE RCU\), \d+ ms after the last: not again\n/, function () {
      assert.equal(launches(), opened + 1); next(); }); }); },
    // The test: logged, nothing opened, other keys too.
    function (next) { fs.writeFileSync(keytest, ''); until(/events of \d+ bytes; a test: nothing opens\n/, next); },
    function (next) { setTimeout(function () { write(Buffer.concat([press(773, 1), press(103, 1)]), function () {
      until(/remote: key 103 on event1 \(LGE RCU\) \(test\)\n/, function () {
        assert.ok(/remote: Home 773 on event1 \(LGE RCU\): nothing opened \(test\)\n/.test(logged)); assert.equal(launches(), opened + 1); next(); });
    }); }, PRESS_GAP_MS); },
    function (next) { fs.unlinkSync(keytest); logged = ''; until(/remote: reading event1 \(LGE RCU\), events of \d+ bytes\n/, next); },
    // Kept in memory (#29): asked for Lightkeeper only, by the server and by the boot hook, which reads the config with grep.
    function (next) { req('POST', '/api/config', { port: 18690, headers: { 'Content-Type': 'application/json' }, body: '{"keepInMemory":true}' }, function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.keepInMemory, true);
      assert.equal(hookLaunch('io.github.chiotas.lightkeeper'), '{"id":"io.github.chiotas.lightkeeper","keepAlive":true}\n');
      assert.equal(hookLaunch('netflix'), '{"id":"netflix"}\n');
      // In memory already: a plain launch, as Hearth's.
      fs.writeFileSync(RUNNING, 'netflix\nio.github.chiotas.lightkeeper\n');
      assert.equal(hookLaunch('io.github.chiotas.lightkeeper'), '{"id":"io.github.chiotas.lightkeeper"}\n');
      next(); }); },
    // Gone from the list, its cat stops; back, it is read again.
    function (next) { fs.writeFileSync(devices, ''); until(/remote: no remote with a Home key in /, function () {
      setTimeout(function () { assert.equal(cats(), ''); next(); }, 200); }); },
    function (next) { logged = ''; fs.writeFileSync(devices, inputDevices(bits)); until(/remote: reading event1/, function () {
      setTimeout(function () { write(press(773, 1), function () { until(/opening Lightkeeper/, function () {
        setTimeout(function () { assert.equal(launches(), opened + 2);
          assert.equal(lastLaunch(), 'luna://com.webos.applicationManager/launch {"id":"io.github.chiotas.lightkeeper"}'); // in memory
          fs.unlinkSync(RUNNING); next(); }, 300); }); }); }, PRESS_GAP_MS); }); },
    function (next) { logged = ''; setTimeout(function () { write(press(773, 1), function () { until(/opening Lightkeeper/, function () {
      setTimeout(function () { assert.equal(launches(), opened + 3);
        assert.equal(lastLaunch(), 'luna://com.webos.applicationManager/launch {"id":"io.github.chiotas.lightkeeper","keepAlive":true}'); next(); }, 300); }); }); }, PRESS_GAP_MS); },
    function (next) { req('POST', '/api/config', { port: 18690, headers: { 'Content-Type': 'application/json' }, body: '{"keepInMemory":false}' }, function (st) {
      assert.equal(st, 200); assert.equal(hookLaunch('io.github.chiotas.lightkeeper'), '{"id":"io.github.chiotas.lightkeeper"}\n'); next(); }); },
    // The key on None: nothing read; Home again: read again.
    function (next) { req('POST', '/api/config', { port: 18690, headers: { 'Content-Type': 'application/json' }, body: '{"key":"none"}' }, function (st, j) {
      assert.equal(st, 200); assert.equal(j.keyStatus, 'off'); until(/remote: off\n/, next); }); },
    function (next) { req('POST', '/api/config', { port: 18690, headers: { 'Content-Type': 'application/json' }, body: '{"key":"home"}' }, function (st, j) {
      assert.equal(st, 200); assert.equal(j.keyStatus, 'reading'); next(); }); },
    function (next) { setTimeout(function () { assert.notEqual(cats(), ''); child.removeAllListeners('exit'); child.kill(); next(); }, 300); },
    function (next) { setTimeout(function () { assert.equal(cats(), '', 'no cat left'); fs.closeSync(fd); next(); }, 300); }
  ];
  function run(i) {
    if (i < steps.length) return steps[i](function () { run(i + 1); });
    done();
  }
  child.on('exit', function (code) { console.error(logged); assert.fail('server exited ' + code); });
  run(0);
}
var PRESS_GAP_MS = 1600; // past the server's 1.5 s between two presses that open

/*
 * "Home opens only Lightkeeper" (homeOnly), on a TV without LG's key filters that says webOS 3.4.3: a
 * made-up /proc with lginput2, and a stand-in ezinject that logs its call and, unless told to stay
 * quiet, writes what the real hook writes when it starts. Off as 1.1.2 left it: nothing changed.
 * On: only Lightkeeper's entries in a keybinds.json with others, the cat stopped once the hook says
 * it started, no second hook where one is there, a Home code of another app left to it, a file that
 * cannot be read left alone; off and --uninstall take out its entries only; webOS 6: no switch.
 */
function hookChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js'), cp = require('child_process'), PORT = 18890;
  var dir = path.join(tmp, 'homeonly'), input = path.join(dir, 'input'), proc = path.join(dir, 'proc'), htmp = path.join(dir, 'tmp');
  var calls = path.join(dir, 'ezinject.calls'), quiet = path.join(dir, 'ezinject.quiet'), data = path.join(dir, 'data');
  var keybinds = path.join(dir, 'lginputhook', 'keybinds.json'), hookLog = path.join(htmp, 'lginput-hook-lginput2.log');
  // Two of them open Lightkeeper as set by hand, one as the README's lginputhook recipe: never Lightkeeper's to take out.
  var others = { 28: { action: 'replace', keycode: 13 }, 1037: { action: 'launch', id: 'netflix' }, 1038: { action: 'launch', id: 'io.github.chiotas.lightkeeper' },
    1042: { action: 'exec', command: 'luna-send -n 1 luna://com.webos.applicationManager/launch \'{"id":"io.github.chiotas.lightkeeper"}\'' } };
  [dir, input, proc, htmp, path.join(proc, '4242'), path.join(proc, '77'), data].forEach(function (d) { fs.mkdirSync(d); });
  fs.writeFileSync(path.join(proc, '4242', 'comm'), 'lginput2\n'); fs.writeFileSync(path.join(proc, '77', 'comm'), 'sh\n');
  cp.execFileSync('mkfifo', [path.join(input, 'event1')]);
  fs.writeFileSync(path.join(dir, 'devices'), inputDevices(/64/.test(process.arch) ? 64 : 32));
  var ezinject = path.join(dir, 'ezinject');
  fs.writeFileSync(ezinject, '#!/bin/sh\necho "$*" >> ' + calls + '\n[ -f ' + quiet + ' ] || echo "InputHook initialized" >> "$2"\n', { mode: 493 });
  // As 1.1.2 saved it: no homeOnly.
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ key: 'home', tiles: [{ id: 'netflix', title: 'Netflix' }] }, null, 2));
  var henv = {};
  Object.keys(process.env).forEach(function (k) { henv[k] = process.env[k]; });
  henv.LIGHTKEEPER_PORT = String(PORT);
  henv.LIGHTKEEPER_DATA = data;
  henv.LIGHTKEEPER_PORT_FILE = path.join(dir, 'port');
  henv.LIGHTKEEPER_KEY_FILTERS = path.join(dir, 'no-key-filters');
  henv.LIGHTKEEPER_INPUT_DEVICES = path.join(dir, 'devices');
  henv.LIGHTKEEPER_DEV_INPUT = input;
  henv.LIGHTKEEPER_KEY_TEST = path.join(dir, 'keytest');
  henv.LIGHTKEEPER_REMOTE_EVERY = '100';
  henv.LIGHTKEEPER_KEYBINDS = keybinds;
  henv.LIGHTKEEPER_PROC = proc;
  henv.LIGHTKEEPER_HOOK_TMP = htmp;
  henv.LIGHTKEEPER_EZINJECT = ezinject;
  henv.FAKE_WEBOS = '3.4.3';
  var child = null, logged = '';
  function start(next) {
    logged = '';
    child = spawn(process.execPath, [server], { env: henv, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', function (d) { logged += d; });
    child.on('exit', function (code) { console.error(logged); assert.fail('server exited ' + code); });
    next();
  }
  function stop(next) { child.removeAllListeners('exit'); child.kill(); setTimeout(next, 200); }
  var until = function (re, cb, n) {
    if (re.test(logged)) return cb();
    if ((n || 0) > 60) { console.error(logged); assert.fail('not logged: ' + re); }
    setTimeout(function () { until(re, cb, (n || 0) + 1); }, 50);
  };
  function get(cb) { req('GET', '/api/config', { port: PORT }, function (st, j) { assert.equal(st, 200); cb(j); }); }
  function post(o, cb) { req('POST', '/api/config', { port: PORT, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }, function (st, j) { assert.equal(st, 200); cb(j); }); }
  function injected() { return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []; }
  function binds() { return JSON.parse(fs.readFileSync(keybinds, 'utf8')); }
  function cats() { try { return cp.execFileSync('pgrep', ['-f', path.join(input, 'event1')]).toString().trim(); } catch (e) { return ''; } }
  function ours(b) { return HOOK_CODES.every(function (c) { return b[c] && b[c].action === 'exec' && b[c].command.indexOf('io.github.chiotas.lightkeeper') !== -1; }); }
  var HOOK_CODES = ['773', '774', '125'];
  // The others and Lightkeeper's entries, as 1.1.6 writes them or asking the boot hook what to launch with (keepInMemory, #29).
  function withOurs(keep) {
    var b = JSON.parse(JSON.stringify(others));
    HOOK_CODES.forEach(function (c) { b[c] = { action: 'exec', command: "if [ -f '" + path.join(__dirname, '..', 'app') + "/appinfo.json' ]; then " + henv.LIGHTKEEPER_LUNA_SEND +
      " -n 1 luna://com.webos.applicationManager/launch " + (keep ? "\"$(/bin/sh '" + HOOK_SCRIPT + "' --launch io.github.chiotas.lightkeeper)\"" : "'{\"id\":\"io.github.chiotas.lightkeeper\"}'") + "; else /bin/sh '" + data + "/lghome.sh'; fi" }; });
    return b;
  }
  var steps = [
    start,
    // Off, as after an update from 1.1.2: the remote read as before, no hook, no keybinds.json, not even its folder.
    function (next) { until(/remote: reading event1 \(LGE RCU\)/, function () { setTimeout(function () { get(function (j) {
      assert.equal(j.homeOnly, false); assert.equal(j.homeOnlyHere, true); assert.equal(j.hookStatus, 'off'); assert.equal(j.keyStatus, 'reading');
      assert.deepEqual(injected(), []); assert.ok(!fs.existsSync(path.dirname(keybinds)), 'no keybinds folder');
      assert.ok(!fs.existsSync(path.join(data, 'lghome.sh'))); assert.ok(!/home key/.test(logged), logged); next();
    }); }, 300); }); },
    function (next) { req('POST', '/api/config', { port: PORT, headers: { 'Content-Type': 'application/json' }, body: '{"homeOnly":"yes"}' }, function (st) { assert.equal(st, 400); next(); }); },
    // Kept in memory, with the key left to LG: nothing of the hook's either.
    function (next) { post({ keepInMemory: true }, function () { setTimeout(function () {
      assert.ok(!fs.existsSync(path.dirname(keybinds)), 'no keybinds folder'); assert.deepEqual(injected(), []); post({ keepInMemory: false }, function () { next(); }); }, 300); }); },
    // On, with other entries in the file: the hook is put in once; while it has not said it started, the cat goes on.
    function (next) {
      fs.mkdirSync(path.dirname(keybinds)); fs.writeFileSync(keybinds, JSON.stringify(others, null, 2), { mode: 420 });
      fs.writeFileSync(quiet, '');
      post({ homeOnly: true }, function () { until(/home key: starting/, function () { setTimeout(function () { get(function (j) {
        assert.equal(j.hookStatus, 'starting'); assert.equal(j.keyStatus, 'reading'); assert.notEqual(cats(), '');
        var i = injected(); assert.equal(i.length, 1); assert.equal(i[0], '-l ' + hookLog + ' 4242 ' + path.join(path.dirname(server), 'homehook', 'libinputhookpp.so'));
        var b = binds(); Object.keys(others).forEach(function (k) { assert.deepEqual(b[k], others[k]); }); assert.ok(ours(b)); assert.equal(Object.keys(b).length, 7);
        assert.equal(fs.statSync(keybinds).mode & 511, 420, 'its mode kept');
        assert.ok(/printf '(\\[0-7]{3}){64,96}' > .*event1\n$/.test(fs.readFileSync(path.join(data, 'lghome.sh'), 'utf8')));
        next();
      }); }, 400); }); });
    },
    // The hook says it started: the cat stops, the marker is put, the Home's Down has LG's Home.
    function (next) { fs.appendFileSync(hookLog, 'InputHook initialized\n'); until(/home key: on/, function () { setTimeout(function () { get(function (j) {
      assert.equal(j.hookStatus, 'on'); assert.equal(j.keyStatus, 'hooked'); assert.equal(cats(), '', 'no cat');
      assert.ok(fs.existsSync(path.join(htmp, 'inputhook'))); assert.equal(fs.readFileSync(path.join(htmp, 'lightkeeper.hook'), 'utf8'), 'lginput2 4242\n');
      assert.equal(injected().length, 1, 'not twice'); next();
    }); }, 400); }); },
    // Kept in memory, on and off: its entries change at once, with no second hook, and go back to 1.1.6's to the byte.
    // The key given back to LG while it is on: none of them left.
    function (next) {
      var text = fs.readFileSync(keybinds, 'utf8');
      assert.equal(text, JSON.stringify(withOurs(false)));
      post({ keepInMemory: true }, function () {
        assert.equal(fs.readFileSync(keybinds, 'utf8'), JSON.stringify(withOurs(true)));
        // The entry run as the hook runs it, without a PATH: the launch the TV gets.
        cp.execFileSync('/bin/sh', ['-c', binds()['773'].command], { env: { LIGHTKEEPER_DATA: data, LIGHTKEEPER_LUNA_SEND: henv.LIGHTKEEPER_LUNA_SEND } });
        assert.equal(fs.readFileSync(path.join(FAKE, 'calls.log'), 'utf8').trim().split('\n').pop(), 'luna://com.webos.applicationManager/launch {"id":"io.github.chiotas.lightkeeper","keepAlive":true}');
        post({ homeOnly: false }, function () {
          assert.deepEqual(binds(), others);
          post({ homeOnly: true }, function () {
            assert.deepEqual(binds(), withOurs(true));
            post({ keepInMemory: false }, function () { assert.equal(fs.readFileSync(keybinds, 'utf8'), text); assert.equal(injected().length, 1); next(); });
          });
        });
      });
    },
    // Off: only its entries go, the cat reads again; on again, the same process is not given the hook twice.
    function (next) { post({ homeOnly: false }, function (j) {
      assert.deepEqual(binds(), others); assert.equal(j.config.hookStatus, 'off');
      until(/remote: reading event1/, function () { setTimeout(function () { assert.notEqual(cats(), ''); next(); }, 200); });
    }); },
    function (next) { post({ homeOnly: true }, function () { setTimeout(function () { get(function (j) {
      assert.equal(j.hookStatus, 'on'); assert.ok(ours(binds())); assert.equal(injected().length, 1); next(); }); }, 400); }); },
    // A restart, as for an update: no second hook in the same process.
    stop, start,
    function (next) { until(/home key: on/, function () { setTimeout(function () { assert.equal(injected().length, 1); next(); }, 300); }); },
    // A Home code another app has (Hearth on 773): left to it, Lightkeeper's others taken out, the cat reads as before.
    function (next) {
      var b = binds(); b[773] = { action: 'launch', id: 'tld.my.customlauncher' }; fs.writeFileSync(keybinds, JSON.stringify(b));
      until(/home key: taken/, function () { setTimeout(function () { get(function (j) {
        var want = JSON.parse(JSON.stringify(others)); want[773] = b[773];
        assert.equal(j.keyStatus, 'reading'); assert.deepEqual(binds(), want); assert.notEqual(cats(), ''); next();
      }); }, 300); });
    },
    // So at a start with no hook yet: none put in.
    function (next) { stop(function () {
      ['lightkeeper.hook', 'inputhook', 'lginput-hook-lginput2.log'].forEach(function (f) { fs.unlinkSync(path.join(htmp, f)); }); fs.unlinkSync(calls);
      start(function () { until(/home key: taken/, function () { setTimeout(function () {
        assert.deepEqual(injected(), []); assert.equal(binds()[773].id, 'tld.my.customlauncher'); assert.ok(!binds()[774]); next(); }, 300); }); });
    }); },
    // A file that cannot be read is left as it is.
    function (next) { fs.writeFileSync(keybinds, '{"773": '); until(/home key: unreadable/, function () { setTimeout(function () {
      assert.equal(fs.readFileSync(keybinds, 'utf8'), '{"773": '); next(); }, 300); }); },
    // Another app's hook in this boot (its marker and log, none of Lightkeeper's): used, no second one put in.
    function (next) { fs.writeFileSync(keybinds, JSON.stringify(others)); stop(next); },
    function (next) { fs.writeFileSync(path.join(htmp, 'inputhook'), ''); fs.writeFileSync(hookLog, 'InputHook initialized\n'); start(next); },
    function (next) { until(/home key: other/, function () { setTimeout(function () { get(function (j) {
      assert.equal(j.keyStatus, 'hooked'); assert.deepEqual(injected(), []); assert.ok(ours(binds())); next(); }); }, 300); }); },
    // --uninstall: its entries out, those with keepAlive too, the others kept, then its data.
    function (next) { post({ keepInMemory: true }, function () { assert.deepEqual(binds(), withOurs(true)); next(); }); },
    function (next) { stop(function () {
      cp.execFileSync(process.execPath, [server, '--uninstall'], { env: henv });
      assert.deepEqual(binds(), others); assert.ok(!fs.existsSync(data)); next();
    }); },
    // Off as 1.1.2 left it, with a keybinds.json of Input Hook's: not a byte changed, on webOS 3 and on webOS 6.
    function (next) {
      fs.mkdirSync(data); fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ key: 'home', tiles: [{ id: 'netflix', title: 'Netflix' }] }));
      var text = JSON.stringify(others, null, 2) + '\n'; fs.writeFileSync(keybinds, text);
      start(function () { until(/remote: reading event1/, function () { setTimeout(function () {
        assert.equal(fs.readFileSync(keybinds, 'utf8'), text); assert.ok(!/home key/.test(logged), logged); stop(next); }, 300); }); });
    },
    // webOS 6, with LG's key filters: no switch, nothing written, no hook.
    function (next) {
      var text = fs.readFileSync(keybinds, 'utf8');
      henv.FAKE_WEBOS = '6.5.3'; henv.LIGHTKEEPER_KEY_FILTERS = path.join(FAKE, 'KeyFilters');
      start(function () { setTimeout(function () { get(function (j) {
        assert.equal(j.homeOnlyHere, false); assert.equal(j.hookStatus, 'off'); assert.equal(fs.readFileSync(keybinds, 'utf8'), text);
        fs.unlinkSync(keybinds); fs.rmdirSync(path.dirname(keybinds));
        stop(function () { start(function () { setTimeout(function () {
          assert.ok(!fs.existsSync(path.dirname(keybinds))); assert.deepEqual(injected(), []); stop(next); }, 600); }); });
      }); }, 600); });
    }
  ];
  function run(i) {
    if (i < steps.length) return steps[i](function () { run(i + 1); });
    done();
  }
  run(0);
}

// The background changed every few minutes (#24), with minutes of 400 ms: only by the Home's reads of the
// config, never twice in a row, the time of the last pick kept over a restart and a new one for each time the
// TV is on; off, as in 1.1.1, the picture stays and the server's file is not even written again.
function everyChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js'), MINUTE = 400, PORT = 18790;
  var eenv = {};
  Object.keys(process.env).forEach(function (k) { eenv[k] = process.env[k]; });
  eenv.LIGHTKEEPER_PORT = String(PORT);
  eenv.LIGHTKEEPER_DATA = path.join(tmp, 'data-every');
  eenv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-every');
  eenv.LIGHTKEEPER_SESSION = path.join(tmp, 'session-every');
  eenv.LIGHTKEEPER_OWN = path.join(tmp, 'own-every');
  eenv.LIGHTKEEPER_MINUTE = String(MINUTE);
  var bgFile = path.join(eenv.LIGHTKEEPER_DATA, 'background-session.json'), as111 = '{"mark":"on1","now":"night"}\n';
  var mineA = 'my-0000000a', mineB = 'my-0000000b';
  fs.mkdirSync(eenv.LIGHTKEEPER_DATA); fs.mkdirSync(path.join(eenv.LIGHTKEEPER_DATA, 'backgrounds'));
  [[mineA, 'night'], [mineB, 'dawn']].forEach(function (m) {
    fs.writeFileSync(path.join(eenv.LIGHTKEEPER_DATA, 'backgrounds', m[0] + '.jpg'), fs.readFileSync(path.join(__dirname, '..', 'app', 'backgrounds', m[1] + '.jpg')));
  });
  fs.writeFileSync(path.join(eenv.LIGHTKEEPER_DATA, 'config.json'), JSON.stringify({ randomBackground: true, backgroundPool: ['night', 'dawn', 'storm'], mine: [mineA, mineB] }));
  fs.writeFileSync(eenv.LIGHTKEEPER_SESSION, 'on1\n');
  fs.writeFileSync(bgFile, as111); // as 1.1.1 kept it, without the time of the pick
  var child, logged, last;
  function start(next) {
    logged = '';
    child = spawn(process.execPath, [server], { env: eenv, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', function (d) { logged += d; });
    child.on('exit', function (code) { console.error(logged); assert.fail('server exited ' + code); });
    (function up(n) {
      if (/ on port \d+/.test(logged)) return next();
      if (!n) { console.error(logged); assert.fail('server not up'); }
      setTimeout(function () { up(n - 1); }, 20);
    })(150);
  }
  function stop() { child.removeAllListeners('exit'); child.kill(); }
  function get(cb) { req('GET', '/api/config', { port: PORT }, function (st, j) { assert.equal(st, 200); cb(j.backgroundNow, j); }); }
  function post(o, cb) {
    req('POST', '/api/config', { port: PORT, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }, function (st, j) { cb(st, j && j.config); });
  }
  function later(cb) { setTimeout(cb, MINUTE + 50); }
  function saved() { return JSON.parse(fs.readFileSync(bgFile, 'utf8')); }
  var own = eenv.LIGHTKEEPER_OWN, dfFree = path.join(tmp, 'df-free');
  // The copies for the Home, each with its inode and time: a copy written again, or taken away and made anew, changes them.
  function copies() {
    return (fs.existsSync(own) ? fs.readdirSync(own) : []).sort().map(function (f) { var st = fs.statSync(path.join(own, f)); return f + ' ' + st.ino + ' ' + st.mtime.getTime(); });
  }
  function lines(re) { return logged.split('\n').filter(function (l) { return re.test(l); }).length; }
  // `n` changes, each a minute after the last, never to the same one nor to `never`; then no copy written, no line logged.
  function changes(n, never, next) {
    var before = copies(), logLines = lines(/background|copy/);
    (function round(k) {
      if (!k) {
        assert.deepEqual(copies(), before, 'no copy written');
        assert.equal(lines(/background|copy/), logLines, 'nothing logged: ' + logged);
        return next();
      }
      later(function () { get(function (now) {
        assert.notEqual(now, last); assert.notEqual(now, never); assert.equal(saved().now, now); last = now;
        setTimeout(function () { round(k - 1); }, 100); // time for a copy, were one made
      }); });
    })(n);
  }
  var steps = [
    start,
    // Off, the default: the picture of this time the TV is on stays, however long the Home reads.
    function (next) { get(function (now, c) {
      assert.equal(c.backgroundEvery, 0); assert.equal(now, 'night');
      later(function () { later(function () { get(function (now2) {
        assert.equal(now2, 'night'); assert.equal(fs.readFileSync(bgFile, 'utf8'), as111, 'not written'); next(); }); }); });
    }); },
    function (next) { post({ backgroundEvery: 2 }, function (st) { assert.equal(st, 400); next(); }); },
    function (next) { post({ backgroundEvery: 0.5 }, function (st, c) { assert.equal(st, 200); assert.equal(c.backgroundEvery, 0.5); assert.equal(c.backgroundNow, 'night', 'not on a save'); next(); }); },
    // On: a save does not change it; the Home's next read does, as the last pick has no time.
    function (next) { post({ backgroundEvery: 1 }, function (st, c) {
      assert.equal(st, 200); assert.equal(c.backgroundEvery, 1); assert.equal(c.backgroundNow, 'night', 'not on a save');
      get(function (now) {
        assert.notEqual(now, 'night'); assert.equal(saved().now, now); assert.equal(typeof saved().at, 'number');
        last = now;
        get(function (now2) { assert.equal(now2, last, 'not before the minute'); next(); });
      });
    }); },
    // After each minute: a save leaves it, the Home's read changes it, never to the same one.
    function (next) { (function round(n) {
      if (!n) return next();
      later(function () { post({ veil: 70 }, function (st, c) {
        assert.equal(c.backgroundNow, last, 'not on a save');
        get(function (now) { assert.notEqual(now, last); assert.equal(saved().now, now); last = now; round(n - 1); });
      }); });
    })(3); },
    // A new time the TV is on, after the minute: one new picture, not two.
    function (next) { later(function () {
      fs.writeFileSync(eenv.LIGHTKEEPER_SESSION, 'on2\n');
      get(function (now) {
        assert.notEqual(now, last); assert.equal(saved().mark, 'on2'); last = now;
        get(function (now2) { assert.equal(now2, last, 'one pick'); next(); });
      });
    }); },
    // A restart of the server, as for an update: the same picture, the next one a minute after the last pick.
    function (next) { stop(); start(function () { get(function (now) {
      assert.equal(now, last, 'kept over a restart');
      later(function () { get(function (now2) { assert.notEqual(now2, last); last = now2; next(); }); });
    }); }); },
    // Pictures of yours: a copy of each that may come, made once; the changes after it write none and log nothing.
    function (next) { post({ backgroundPool: [mineA, mineB, 'storm'] }, function (st, c) {
      last = c.backgroundNow;
      owned([mineA, mineB], function () { changes(5, null, next); }, own, eenv.LIGHTKEEPER_DATA);
    }); },
    // Room for one copy only, the 39 KB one: the other is left out of the changes, and its line logged
    // when the copies are made, not at each change. Off, the copies of the others go.
    function (next) { post({ randomBackground: false }, function () { owned([], function () {
      fs.writeFileSync(dfFree, String(64 * 1024 + 50)); // KB: 50 over the margin
      post({ randomBackground: true }, function () { owned([mineA], function () {
        setTimeout(function () {
          var said = lines(/no copy of my-0000000b for the Home/);
          assert.ok(said >= 1, logged);
          changes(4, mineB, function () {
            assert.equal(lines(/no copy of my-0000000b for the Home/), said);
            fs.writeFileSync(dfFree, '10485760');
            post({ backgroundEvery: 0 }, function (st, c) { owned([c.backgroundNow].filter(function (b) { return b === mineA; }), next, own, eenv.LIGHTKEEPER_DATA); });
          });
        }, 200);
      }, own, eenv.LIGHTKEEPER_DATA); });
    }, own, eenv.LIGHTKEEPER_DATA); }); },
    function (next) { post({ backgroundEvery: 1 }, function () { next(); }); },
    // Fewer than two to pick from, or the random background off: none, whatever the time.
    function (next) { post({ backgroundPool: ['night'] }, function (st, c) {
      assert.equal(c.backgroundNow, null);
      later(function () { get(function (now) { assert.equal(now, null); next(); }); });
    }); },
    // The random background off with the minutes left at 5: nothing changes, nothing is copied or written.
    function (next) { post({ backgroundPool: null, randomBackground: false, backgroundEvery: 5 }, function (st, c) {
      assert.equal(c.backgroundNow, null); assert.equal(c.backgroundEvery, 5);
      owned([], function () {
        var file = fs.readFileSync(bgFile, 'utf8');
        later(function () { get(function (now, c2) {
          assert.equal(now, null); assert.equal(c2.preset, 'godrevy'); assert.equal(fs.readFileSync(bgFile, 'utf8'), file);
          owned([], next, own, eenv.LIGHTKEEPER_DATA);
        }); });
      }, own, eenv.LIGHTKEEPER_DATA);
    }); }
  ];
  function run(i) {
    if (i < steps.length) return steps[i](function () { run(i + 1); });
    stop();
    done();
  }
  run(0);
}

// The video background's upload, against a server of its own, with minutes of 400 ms: written as it comes, in
// place only when whole; whatever goes wrong leaves the video there was and no part file.
function videoChecks(done) {
  var server = path.join(__dirname, '..', 'app', 'service', 'server.js'), PORT = 18590, net = require('net'), venv = {};
  Object.keys(process.env).forEach(function (k) { venv[k] = process.env[k]; });
  var folder = venv.LIGHTKEEPER_VIDEO = path.join(tmp, 'video-own'), data = venv.LIGHTKEEPER_DATA = path.join(tmp, 'data-video');
  venv.LIGHTKEEPER_PORT = String(PORT); venv.LIGHTKEEPER_MINUTE = '400';
  venv.LIGHTKEEPER_PORT_FILE = path.join(tmp, 'port-video'); venv.LIGHTKEEPER_OWN = path.join(tmp, 'own-video');
  // df that knows where it is asked about: 10 GB anywhere, but for the partition of the videos (tmp, until the folder is made).
  var room = path.join(tmp, 'video-free'), df = venv.LIGHTKEEPER_DF = path.join(tmp, 'df-video');
  fs.writeFileSync(df, '#!/bin/sh\nn=10485760\ncase "$2" in "' + folder + '"|"' + tmp + '") n=$(cat "' + room + '") ;; esac\necho Filesystem\necho "/dev/fake 20971520 1 $n 1% /x"\n', { mode: 493 });
  fs.writeFileSync(room, '10485760');
  var child, film = Buffer.concat([Buffer.from('\0\0\0\x18ftypqt  '), Buffer.alloc(300000, 7)]), kept;
  function start(next) {
    var logged = '';
    child = spawn(process.execPath, [server], { env: venv, stdio: ['ignore', 'pipe', 'inherit'] });
    child.on('exit', function (code) { console.error(logged); assert.fail('server exited ' + code); });
    child.stdout.on('data', function (d) { logged += d; if (next && / on port \d+/.test(logged)) { var n = next; next = null; n(); } });
  }
  function stop() { child.removeAllListeners('exit'); child.kill(); }
  function files() { return fs.existsSync(folder) ? fs.readdirSync(folder).sort() : null; }
  function post(body, cb, headers) {
    var h = { 'Content-Type': 'video/mp4', 'Content-Length': body.length };
    Object.keys(headers || {}).forEach(function (k) { h[k] = headers[k]; });
    req('POST', '/api/video', { port: PORT, headers: h, body: body }, cb);
  }
  function get(cb) { req('GET', '/api/config', { port: PORT }, function (st, j) { assert.equal(st, 200); cb(j); }); }
  function turn(on, cb) { var o = json({ videoBackground: on }); o.port = PORT; req('POST', '/api/config', o, cb); }
  // The video there was, and nothing else in the folder, once the server has seen to it.
  function same(next, n) { if (files().join() !== kept && n !== 0) return setTimeout(function () { same(next, (n || 60) - 1); }, 50); assert.equal(files().join(), kept); get(function (c) { assert.equal(c.video.src, 'file://' + path.join(folder, kept)); next(); }); }
  // An upload that says it is as long as the film, and sends half.
  function half(cb) {
    var c = net.connect(PORT, '127.0.0.1', function () {
      c.write('POST /api/video HTTP/1.1\r\nHost: 127.0.0.1:' + PORT + '\r\nContent-Type: video/mp4\r\nContent-Length: ' + film.length + '\r\n\r\n');
      c.write(film.slice(0, film.length / 2));
      (function wait() { if (files().indexOf('upload.part') === -1) return setTimeout(wait, 20); cb(c); })();
    });
    c.on('error', function () {});
  }
  var steps = [
    start,
    // Nothing touched: no folder, by the reads of the config, a save or the question of the room.
    function (next) { get(function (c) { assert.equal(c.video, null); assert.equal(c.videoBackground, false); turn(true, function (st) { assert.equal(st, 400);
      req('GET', '/api/video', { port: PORT }, function (st2, j) { assert.equal(st2, 200); assert.equal(j.free, 10485760 * 1024); assert.equal(files(), null, 'no folder'); next(); }); }); }); },
    // Its guards, before a byte is kept.
    function (next) { post(film, function (st) { assert.equal(st, 415);
      post(film, function (st2) { assert.equal(st2, 415);
        req('POST', '/api/video', { port: PORT, headers: { 'Content-Type': 'video/mp4', 'Transfer-Encoding': 'chunked' }, body: film }, function (st3) { assert.equal(st3, 411);
          fs.writeFileSync(room, String(64 * 1024 + 200)); // 200 KB over the margin, there alone
          post(film, function (st4, j) { assert.equal(st4, 507); assert.equal(j.error, 'space'); fs.writeFileSync(room, '10485760'); assert.equal(files(), null); next(); });
        });
      }, { Origin: 'http://evil.example' }); }, { 'Content-Type': 'text/plain' }); },
    // Saved whole, readable by the Home, off until turned on; the config says where it is and how big.
    function (next) { post(film, function (st, j) {
      assert.equal(st, 200); kept = files().join(); assert.ok(/^video-[0-9a-f]{8}\.mp4$/.test(kept), kept);
      assert.deepEqual(j.config.video, { src: 'file://' + path.join(folder, kept), bytes: film.length }); assert.equal(j.config.videoBackground, false);
      assert.ok(fs.readFileSync(path.join(folder, kept)).equals(film));
      assert.equal(fs.statSync(folder).mode & 511, 493); assert.equal(fs.statSync(path.join(folder, kept)).mode & 511, 420);
      turn(true, function (st2, j2) { assert.equal(st2, 200); assert.equal(j2.config.videoBackground, true); next(); });
    }); },
    // No MP4 or MOV; cut halfway: the video there was stays.
    function (next) { post(jpeg, function (st) { assert.equal(st, 400); same(next); }); },
    function (next) { half(function (c) { c.destroy(); same(next); }); },
    // Two at once: the second is refused. The first, stalled, is let go by the server after its two minutes.
    function (next) { half(function (c) {
      var t0 = Date.now();
      post(film, function (st) { assert.equal(st, 409); });
      c.on('close', function () { assert.ok(Date.now() - t0 < 3000, 'closed by the server'); same(next); });
    }); },
    // Another in its place: a new name, the old one gone, still on.
    function (next) { post(film, function (st, j) { assert.equal(st, 200); assert.notEqual(files().join(), kept); kept = files().join(); assert.ok(/^video-/.test(kept)); assert.equal(j.config.videoBackground, true); same(next); }); },
    // Started again: what a cut upload left goes, the video stays. Its file missing or cut short: none, for the Home.
    function (next) { stop(); fs.writeFileSync(path.join(folder, 'upload.part'), 'x'); fs.writeFileSync(path.join(folder, 'video-00000000.mp4'), 'x'); start(function () { same(next); }); },
    function (next) { fs.writeFileSync(path.join(folder, kept), 'x'); get(function (c) { assert.equal(c.video, null); fs.unlinkSync(path.join(folder, kept)); get(function (c2) { assert.equal(c2.video, null); next(); }); }); },
    // Taken away, with its switch; and with the app.
    function (next) { post(film, function () { req('DELETE', '/api/video', { port: PORT }, function (st, j) {
      assert.equal(st, 200); assert.equal(j.config.video, null); assert.equal(j.config.videoBackground, false); assert.deepEqual(files(), []);
      post(film, function (st2) { assert.equal(st2, 200); stop();
        require('child_process').execFileSync(process.execPath, [server, '--uninstall'], { env: venv }); assert.equal(files(), null); next(); });
    }); }); }
  ];
  function run(i) { if (i < steps.length) return steps[i](function () { run(i + 1); }); done(); }
  run(0);
}
