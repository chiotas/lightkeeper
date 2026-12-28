/*
 * Lightkeeper settings server.
 *
 * Serves the settings page and the config the Home reads, on port 8090 or the
 * one chosen in the settings, to the TV itself and its local network only.
 * Started and kept running by the boot hook (lightkeeper-init). It runs no
 * command it is sent: the only programs it starts are luna-send, with calls
 * written here, GlassHouse's tvwebctl, curl for the newest release's manifest
 * and package, update.sh to install that package and, on webOS 2 and 3, cat to
 * read the remote's Home key and, with "Home only opens Lightkeeper" on, ezinject.
 *
 *   node server.js              serve
 *   node server.js --uninstall  put the remote keys back, remove the hook,
 *                               the settings and the app
 *   node server.js --port 8091  the port from the next start, for when the
 *                               settings page cannot be opened
 *
 * Strict ES5: it runs on the TV's own node, which is 0.12 on webOS 3 and 4, 0.10 on webOS 2.
 */
'use strict';
var http = require('http');
var fs = require('fs');
var path = require('path');
var os = require('os');
var net = require('net');
var crypto = require('crypto');
var vm = require('vm');
var execFile = require('child_process').execFile;
var spawn = require('child_process').spawn;

var VERSION = '1.1.9';
var APP_ID = 'io.github.chiotas.lightkeeper';
var HERE = __dirname;
var APP_DIR = path.dirname(HERE);
// Each path can be moved by an environment variable, which only the tests set.
var DATA = process.env.LIGHTKEEPER_DATA || '/var/lib/lightkeeper';
var TVWEB = process.env.LIGHTKEEPER_TVWEB || '/var/lib/tvweb';
var HOOK = process.env.LIGHTKEEPER_HOOK || '/var/lib/webosbrew/init.d/60-lightkeeper';
var LUNA_SEND = process.env.LIGHTKEEPER_LUNA_SEND || '/usr/bin/luna-send';
var KEY_FILTERS = process.env.LIGHTKEEPER_KEY_FILTERS || '/usr/lib/qt5/qml/KeyFilters';
// The port in use, for the Home to find when it is not where it was.
var PORT_FILE = process.env.LIGHTKEEPER_PORT_FILE || '/tmp/lightkeeper.port';
var DEFAULT_PORT = +process.env.LIGHTKEEPER_PORT || 8090;
var CONFIG = path.join(DATA, 'config.json');
// The pictures uploaded, as <id>.jpg, each with <id>-thumb.jpg for the settings page.
// Up to 1.0.7 there was one, background.jpg, moved into the list at start (migrate).
var MINE = path.join(DATA, 'backgrounds');
var MINE_ID = /^my-[0-9a-f]{8}$/;
// A copy of the pictures the Home may show first, as own/<id>.jpg beside its page (syncOwn).
var OWN = process.env.LIGHTKEEPER_OWN || path.join(APP_DIR, 'own');
// Left free where DATA is after a picture is saved, for what else the TV keeps there,
// its database, logs and settings. On a C1 with webOS 6.5.3 (26/10) /var/lib/lightkeeper
// is on an overlay of 739536 KB, 391944 KB free: 64 MB keeps 9% of it, and leaves about
// 319 MB for pictures. Lightkeeper's own updates download to /tmp, not here. Where LG
// downloads its firmware has not been checked. MB are 1024 × 1024 bytes, here and in
// the settings page.
var MIN_FREE = 64 * 1024 * 1024;
var DF = process.env.LIGHTKEEPER_DF || 'df';
var MAX_THUMB = 512 * 1024;
// The logos uploaded for tiles, as <id>.png: white on transparency, at most 2000 × 240,
// trimmed and sized by the settings page. Kept beside the config, so a new install keeps them.
var MY_LOGOS = path.join(DATA, 'logos');
var LOGO_ID = /^up-[0-9a-f]{8}$/;
var MAX_LOGO = 1024 * 1024;
var MAX_LOGOS = 50;
// The video background, one at a time, as video-<rev>.mp4: outside the app's folder, which an update
// empties, and outside DATA, which has less room. Made by the first upload.
var VIDEO = process.env.LIGHTKEEPER_VIDEO || '/media/developer/lightkeeper-video';
// A new mark each time the TV comes on, written by the boot hook; the background picked for it.
var SESSION_FILE = process.env.LIGHTKEEPER_SESSION || '/tmp/lightkeeper.session';
var BG_SESSION = path.join(DATA, 'background-session.json');
// A minute, for backgroundEvery and a video that stops coming: only the tests shorten it.
var MINUTE = +process.env.LIGHTKEEPER_MINUTE || 60000;
// The backgrounds the app carries, by id, from backgrounds/index.json.
var PRESETS = (function () {
  try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'backgrounds', 'index.json'), 'utf8')).map(function (b) { return b.id; }); }
  catch (e) { return ['godrevy']; }
})();

var MAX_JSON = 64 * 1024;
// When this server started: the Home asks again for what failed while it was down.
var STARTED = Date.now();
var MAX_IMAGE = 12 * 1024 * 1024;
// A ceiling against absurd configs; the Home loads icons only as they come into view.
var MAX_TILES = 50;

// GlassHouse's key filter (lib/remotekeys.js): what each key opens is the
// configd value glasshouse.remoteKeys, kept in remotekeys.json beside it.
var REMOTE_KEYS = path.join(TVWEB, 'remotekeys.json');
var REMOTE_KEYS_VALUE = 'glasshouse.remoteKeys';
var FILTER_FILE = path.join(TVWEB, 'remotekeys-filter.js');
var CHAIN = 'com.webos.surfacemanager.keyFilters';
// The keys GlassHouse's JavaScript filter can change, offered where this TV's
// own filter files name them. Home is GlassHouse's `home` entry.
var KEYS = [
  { key: 'netflix', symbol: 'Key_webOS_Netflix', title: 'Netflix' },
  { key: 'amazon', symbol: 'Key_webOS_Amazon', title: 'Prime Video' },
  { key: 'disneyplus', symbol: 'Key_webOS_Disneyplus', title: 'Disney+' },
  { key: 'lgchannels', symbol: 'Key_webOS_LGChannels', title: 'LG Channels' },
  { key: 'rakutentv', symbol: 'Key_webOS_RakutenTV', title: 'Rakuten TV' },
  { key: 'apps', symbol: 'Key_webOS_Apps', title: 'Apps' },
  { key: 'guide', symbol: 'Key_webOS_TVGuide', title: 'Guide' },
  { key: 'input', symbol: 'Key_webOS_InputSource', title: 'Input' },
  { key: 'livetv', symbol: 'Key_webOS_InputTV', title: 'TV' },
  { key: 'info', symbol: 'Key_webOS_Info', title: 'Info' },
  { key: 'red', symbol: 'Key_webOS_Red', title: 'Red' },
  { key: 'green', symbol: 'Key_webOS_Green', title: 'Green' },
  { key: 'yellow', symbol: 'Key_webOS_Yellow', title: 'Yellow' },
  { key: 'blue', symbol: 'Key_webOS_Blue', title: 'Blue' }
];

// The tiles a first start picks, those of them this TV has, in this order.
var USUAL_APPS = ['netflix', 'amazon', 'youtube.leanback.v4', 'com.disney.disneyplus-prod',
  'cdp-30', 'spotify-beehive', 'com.apple.appletv'];

// The clock's typefaces and sizes; thin and medium are how it has always looked.
var CLOCK_STYLES = ['thin', 'classic', 'bold', 'mono', 'rounded', 'digital'];
var CLOCK_SIZES = ['small', 'medium', 'large'];

var DEFAULTS = {
  clock: '24',
  clockStyle: 'thin',
  clockSize: 'medium',
  clockSide: 'left',
  // The clock in the weather city's time, for a TV set to the wrong time zone; off, it is the TV's.
  cityTime: false,
  units: 'c',
  weather: null,
  tiles: null,
  tileStyle: 'text',
  labels: 'all',
  // Two rows, off as before 1.0.10; the break is kept when they are turned off.
  twoRows: false,
  rowBreak: null,
  openApps: false,
  startTile: 'last',
  hideGear: false,
  // Seconds with nothing pressed before the Home hides its tiles; 0 is off, as up to 1.1.5.
  hideTilesAfter: 0,
  preset: 'godrevy',
  background: { custom: false, rev: 0 },
  mine: [],
  // The logos uploaded, by id: [width, height].
  myLogos: {},
  randomBackground: false,
  backgroundPool: null,
  // Minutes between random pictures while the Home is on screen (#24); 0 is off, as up to 1.1.1,
  // and 0.5 is thirty seconds.
  backgroundEvery: 0,
  // The video over the picture, off as up to 1.1.7; and the one stored, { rev, bytes }, written by its upload only.
  videoBackground: false,
  video: null,
  veil: 80,
  // How solid the clock, the weather with Home Assistant's line, the tiles and the selected tile are,
  // in percent: as up to 1.1.1 until changed.
  clockOpacity: 100,
  weatherOpacity: 90,
  tilesOpacity: 72,
  selectedOpacity: 100,
  key: 'home',
  // On webOS 2 and 3, the Home key taken from LG by Input Hook's key hook, as Hearth does; off as up to 1.1.2.
  homeOnly: false,
  openAtPowerOn: true,
  // Lightkeeper launched with keepAlive, so that the TV may keep it in memory (#29); off as up to 1.1.6.
  keepInMemory: false,
  // Lightkeeper among the TV's inputs, off as up to 1.0.11: then eim is never asked.
  tvInput: false,
  port: DEFAULT_PORT,
  pin: null
};

/* ---------- small helpers ---------- */

function log(text) { console.log(new Date().toISOString() + ' ' + text); }

function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

function copy(v) { return JSON.parse(JSON.stringify(v)); }

// Written beside and renamed into place, so a power cut never leaves half a file.
function writeAtomic(file, data, mode) {
  var tmp = file + '.tmp';
  fs.writeFileSync(tmp, data, { mode: mode || 384 });
  fs.renameSync(tmp, file);
}

function rmrf(p) {
  var st;
  try { st = fs.lstatSync(p); } catch (e) { return; }
  if (st.isDirectory()) {
    fs.readdirSync(p).forEach(function (f) { rmrf(path.join(p, f)); });
    fs.rmdirSync(p);
  } else {
    fs.unlinkSync(p);
  }
}

/* ---------- luna ---------- */

// One call at a time: node 0.12 has frozen with several luna-send children
// starting together (GlassHouse, lib/luna.js). cb(reply) with null on failure.
var lunaQueue = [];
function luna(uri, params, cb) {
  lunaQueue.push({ uri: uri, params: params, cb: cb || function () {}, retried: false });
  if (lunaQueue.length === 1) lunaNext();
}

function lunaNext() {
  var job = lunaQueue[0];
  if (!job) return;
  execFile(LUNA_SEND, ['-n', '1', '-w', '8000', 'luna://' + job.uri, JSON.stringify(job.params)],
    { timeout: 10000, maxBuffer: 4 * 1024 * 1024 }, function (err, stdout) {
      // A child killed by a signal nobody sent died before reaching luna-send
      // (seen with node 8 on webOS 6.5): safe to run once more.
      if (err && err.signal && !err.killed && !job.retried) {
        job.retried = true;
        return lunaNext();
      }
      lunaQueue.shift();
      var r = null;
      try { r = JSON.parse(String(stdout)); } catch (e) {}
      lunaNext();
      job.cb(r && r.returnValue !== false ? r : null);
    });
}

/* ---------- config ---------- */

var config = null;

function loadConfig() {
  var c = copy(DEFAULTS);
  try {
    var saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    Object.keys(DEFAULTS).forEach(function (k) { if (has(saved, k)) c[k] = saved[k]; });
  } catch (e) {}
  if (typeof validate({ port: c.port }, []) === 'string') c.port = DEFAULT_PORT; // edited by hand
  return c;
}

// Pretty-printed: the boot hook reads "openAtPowerOn": true, "keepInMemory": true and "key": "home" with grep.
function saveConfig() {
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, 448);
  writeAtomic(CONFIG, JSON.stringify(config, null, 2) + '\n');
}

// What the Home and the page see: everything but the PIN. `turn`: a read of it, not a save (sessionBackground).
function publicConfig(turn) {
  var c = copy(config);
  delete c.pin;
  c.pinSet = !!config.pin;
  c.version = VERSION;
  c.address = lanAddress();
  c.port = PORT;
  c.portTaken = portTaken;
  c.saverPausedUntil = saverUntil > Date.now() ? saverUntil : 0;
  c.started = STARTED;
  c.backgroundNow = sessionBackground(turn);
  c.inputStatus = inputStatus;
  // The switch is shown where the remote is read for the Home key (webOS 2 and 3), or while it is on.
  c.homeOnlyHere = remoteMode === 'open';
  c.hookStatus = hookState;
  c.appsGone = appsGone(config.tiles, appsCache);
  c.video = videoStored();
  return c;
}

/*
 * A background for each time the TV comes on, at random among those ticked: kept until
 * the TV goes off and on again, and never the one of the time before. The boot hook
 * writes a new mark in SESSION_FILE then, and at a cold start; an update of the app
 * keeps it. Null when off, or with fewer than two to pick from: the Home shows the chosen one.
 * With backgroundEvery, a read of the config (`turn`), the Home's every few seconds while it is
 * on screen, also picks another once that many minutes have gone by since the last pick (#24):
 * one the Home can show at once at power on, the app's own or a picture of yours with its copy
 * (syncOwn), so with too little room for every copy the others are left out. Such a change
 * writes only BG_SESSION: no copy, and no line in the log, which only the boot hook trims.
 */
function bgPool() {
  var all = PRESETS.concat(mineIds());
  return config.backgroundPool ? all.filter(function (b) { return config.backgroundPool.indexOf(b) !== -1; }) : all;
}

/* ---------- the pictures uploaded ---------- */

function minePath(id, thumb) { return path.join(MINE, id + (thumb ? '-thumb' : '') + '.jpg'); }

// Those in the list that are there, in the order they came.
function mineIds() {
  return ((config && config.mine) || []).filter(function (id) { return MINE_ID.test(id) && fs.existsSync(minePath(id)); });
}

function newMineId() {
  var id;
  do { id = 'my-' + crypto.randomBytes(4).toString('hex'); } while (fs.existsSync(minePath(id)));
  return id;
}

// The background chosen: an uploaded picture while it is there, else one the app carries.
function chosenFile() {
  var b = config.background;
  if (b.custom && MINE_ID.test(b.id || '') && fs.existsSync(minePath(b.id))) return minePath(b.id);
  return path.join(APP_DIR, 'backgrounds', (PRESETS.indexOf(config.preset) !== -1 ? config.preset : PRESETS[0]) + '.jpg');
}

// Up to 1.0.7, one picture as background.jpg: now the first of the list, chosen as it was.
function migrate() {
  var old = path.join(DATA, 'background.jpg');
  if (!fs.existsSync(old)) return;
  if (!fs.existsSync(MINE)) fs.mkdirSync(MINE, 448);
  var id = newMineId();
  fs.renameSync(old, minePath(id));
  config.mine = [id].concat(config.mine || []);
  if (config.background.custom) config.background = { custom: true, id: id, rev: config.background.rev || 0 };
  saveConfig();
  log('background.jpg is now backgrounds/' + id + '.jpg');
}

/*
 * The Home loads the app's own backgrounds as files beside its page, at once; an uploaded
 * picture came from this server, which at power on is up well after the Home is on screen
 * (on a C1 with webOS 6.5.3, 30/10: the Home on screen 27.6 s after a restart, this server
 * 11 to 12 s later), so until then the Home stayed black. It now looks first for a copy in
 * the app, own/<id>.jpg: the chosen picture and, with a random background, the one picked
 * for this time the TV is on. Anything else there goes. Made again at each start, in case an
 * update of the app emptied its folder, and after each change; taken away with the app.
 * Never at the cost of MIN_FREE where the app is: without a copy, the Home asks this server,
 * as up to 1.0.13.
 */
function ownPath(id) { return path.join(OWN, id + '.jpg'); }

function syncOwn() {
  freeSpace(function (free) {
    var b = config.background, now = sessionBackground();
    // Changed every few minutes: a copy of each picture of yours that may come, made once, so a change writes none (#24).
    var want = [b.custom ? b.id : null, now].concat(now && config.backgroundEvery > 0 ? bgPool() : []).filter(function (id, i, all) {
      return MINE_ID.test(id || '') && all.indexOf(id) === i && fs.existsSync(minePath(id));
    });
    try {
      (fs.existsSync(OWN) ? fs.readdirSync(OWN) : []).forEach(function (f) {
        if (want.indexOf(f.replace(/\.jpg$/, '')) === -1) fs.unlinkSync(path.join(OWN, f));
      });
      want.forEach(function (id) {
        if (fs.existsSync(ownPath(id))) return;
        var data = fs.readFileSync(minePath(id));
        if (free === null || free - data.length < MIN_FREE) return log('no copy of ' + id + ' for the Home: ' + (free === null ? 'free space unknown' : free + ' bytes free'));
        if (!fs.existsSync(OWN)) fs.mkdirSync(OWN, 493);
        writeAtomic(ownPath(id), data, 420); // readable by the Home, which does not run as root
        free -= data.length;
      });
    } catch (e) { log('copies for the Home: ' + e.message); }
  }, APP_DIR);
}

// Bytes free where DATA is, or `where`, from df: node has no statfs before 18. cb(null) when it cannot tell.
function freeSpace(cb, where) {
  var dir = where || DATA;
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  execFile(DF, ['-k', dir], { timeout: 5000 }, function (err, out) {
    // After the header, wrapped or not: filesystem, size, used, available.
    var w = String(out || '').split('\n').slice(1).join(' ').trim().split(/\s+/), kb = parseInt(w[3], 10);
    cb(!err && kb >= 0 ? kb * 1024 : null);
  });
}

function mineSizes() {
  return mineIds().map(function (id) {
    var n = 0;
    [false, true].forEach(function (t) { try { n += fs.statSync(minePath(id, t)).size; } catch (e) {} });
    return { id: id, bytes: n };
  });
}

/* ---------- the video background ---------- */

function videoPath(rev) { return path.join(VIDEO, 'video-' + rev + '.mp4'); }

// The video stored, for the Home to play as a file; null when it is missing or cut short.
function videoStored() {
  var v = config && config.video;
  try { return v && fs.statSync(videoPath(v.rev)).size === v.bytes ? { src: 'file://' + videoPath(v.rev), bytes: v.bytes } : null; } catch (e) { return null; }
}

// Anything but the video in the config goes, as what a cut upload left; not the upload going on.
function cleanVideo() {
  try {
    fs.readdirSync(VIDEO).forEach(function (f) {
      if (!(config.video && f === path.basename(videoPath(config.video.rev))) && !(receiving && f === 'upload.part')) fs.unlinkSync(path.join(VIDEO, f));
    });
  } catch (e) { if (e.code !== 'ENOENT') log('video: ' + e.message); }
}

// MP4 and MOV start with a box named ftyp.
function isMp4(file) {
  var b = Buffer.alloc ? Buffer.alloc(4) : new Buffer(4), fd = fs.openSync(file, 'r');
  try { return fs.readSync(fd, b, 0, 4, 4) === 4 && b.toString('ascii') === 'ftyp'; } finally { fs.closeSync(fd); }
}

/*
 * A video sent by the settings page: written to disk as it comes, and in the old one's place only once
 * it is all there. A refusal still lets the rest of the body in, or the browser would not read the answer.
 */
var receiving = false;
function receiveVideo(req, res) {
  var size = req.headers['transfer-encoding'] ? 0 : +req.headers['content-length'], part = path.join(VIDEO, 'upload.part');
  var out = null, came = false, over = false;
  if (!(size > 0)) return send(res, 411, { ok: false, error: 'the size of the video is expected' });
  if (receiving) return send(res, 409, { ok: false, error: 'another video is being sent' });
  receiving = true;
  function end(status, body) {
    if (over) return;
    over = true;
    receiving = false;
    if (out && status !== 200) {
      req.unpipe(out);
      out.destroy();
      req.resume();
      try { fs.unlinkSync(part); } catch (e) {}
    }
    send(res, status, body);
  }
  // A phone that goes away without a word: two minutes of nothing close the connection.
  req.socket.setTimeout(2 * MINUTE);
  req.on('end', function () { came = true; });
  req.on('error', function () {});
  req.on('close', function () {
    if (came || over) return;
    log('video: the upload was cut');
    end(400, { ok: false, error: 'the upload was cut' });
  });
  freeSpace(function (free) {
    if (over) return;
    if (free === null || free - size < MIN_FREE) {
      log('video refused: ' + (free === null ? 'free space unknown' : free + ' bytes free'));
      return end(507, { ok: false, error: 'space', free: free, keepFree: MIN_FREE });
    }
    try { if (!fs.existsSync(VIDEO)) fs.mkdirSync(VIDEO, 493); } catch (e) { return end(500, { ok: false, error: e.message }); }
    out = fs.createWriteStream(part, { mode: 420 }); // readable by the Home, which does not run as root
    out.on('error', function (e) { end(500, { ok: false, error: e.message }); });
    out.on('finish', function () {
      if (over) return;
      var was = config.video;
      try {
        if (fs.statSync(part).size !== size) return end(400, { ok: false, error: 'the upload was cut' });
        if (!isMp4(part)) return end(400, { ok: false, error: 'an MP4 or MOV video is expected' });
        var rev = crypto.randomBytes(4).toString('hex');
        fs.renameSync(part, videoPath(rev));
        config.video = { rev: rev, bytes: size };
        saveConfig();
      } catch (e) {
        config.video = was;
        cleanVideo();
        return end(500, { ok: false, error: e.message });
      }
      cleanVideo();
      end(200, { ok: true, config: publicConfig() });
    });
    req.pipe(out);
  }, VIDEO);
}

/* ---------- the logos uploaded ---------- */

function logoPath(id) { return path.join(MY_LOGOS, id + '.png'); }

// Those in the config that are there.
function myLogos() {
  var all = (config && config.myLogos) || {}, out = {};
  Object.keys(all).forEach(function (id) { if (LOGO_ID.test(id) && fs.existsSync(logoPath(id))) out[id] = all[id]; });
  return out;
}

function newLogoId() {
  var id;
  do { id = 'up-' + crypto.randomBytes(4).toString('hex'); } while (fs.existsSync(logoPath(id)));
  return id;
}

function pickBackground(pool, last, rnd) {
  if (pool.length < 2) return null;
  var others = pool.filter(function (b) { return b !== last; });
  return others[Math.floor((rnd || Math.random)() * others.length)];
}

// Whether the picture is due for a change, every `every` ms since `at`; a clock set back, or no `at`, makes it due.
function bgDue(every, at, now) { return every > 0 && !(now - at >= 0 && now - at < every); }

var bgSession = null; // {mark, now, at}
function sessionBackground(turn) {
  if (!config.randomBackground) return null;
  var pool = bgPool();
  if (pool.length < 2) return null;
  if (!bgSession) {
    try { bgSession = JSON.parse(fs.readFileSync(BG_SESSION, 'utf8')); } catch (e) { bgSession = {}; }
  }
  var mark = '';
  try { mark = fs.readFileSync(SESSION_FILE, 'utf8').trim(); } catch (e) {}
  var kept = mark === bgSession.mark && pool.indexOf(bgSession.now) !== -1;
  var turned = kept && !!turn && bgDue(config.backgroundEvery * MINUTE, bgSession.at, Date.now());
  if (kept && !turned) return bgSession.now;
  var next = turned ? pickBackground([bgSession.now].concat(pool.filter(function (id) {
    return id !== bgSession.now && (!MINE_ID.test(id) || fs.existsSync(ownPath(id)));
  })), bgSession.now) : pickBackground(pool, bgSession.now);
  if (!next) return bgSession.now; // none ready to come
  bgSession = { mark: mark, now: next, at: Date.now() };
  try { writeAtomic(BG_SESSION, JSON.stringify(bgSession) + '\n'); } catch (e) {}
  if (turned) return next;
  log('background for this time the TV is on: ' + next);
  syncOwn();
  return next;
}

/*
 * The screen saver paused for a while: the TV asks every client registered
 * with registerScreenSaverRequest before it starts the screen saver, and one
 * answering ack false keeps it off. Until saverUntil, then LG's again. Held in
 * memory only, so a restart of the TV ends it too: an OLED should not show a
 * still picture for long.
 */
var saverUntil = 0, saverChild = null, saverTimer = null;

function pauseSaver(ms) {
  saverUntil = ms ? Date.now() + ms : 0;
  clearTimeout(saverTimer);
  if (!ms) {
    if (saverChild) saverChild.kill();
    return;
  }
  saverTimer = setTimeout(function () { pauseSaver(0); }, ms);
  // A screen saver already on goes away too: it takes the first key it gets, so a
  // Back sent only while it shows reaches nothing behind it (as GlassHouse does).
  luna('com.webos.service.tvpower/power/getPowerState', {}, function (r) {
    if (r && r.state === 'Screen Saver') luna('com.webos.service.networkinput/test/sendKeyCode', { keyCode: 412 });
  });
  if (saverChild) return;
  var child = saverChild = spawn(LUNA_SEND, ['-i', 'luna://com.webos.service.tvpower/power/registerScreenSaverRequest',
    JSON.stringify({ subscribe: true, clientName: APP_ID })], { stdio: ['ignore', 'pipe', 'ignore'] });
  var rest = '';
  child.stdout.on('data', function (d) {
    var lines = (rest + d).split('\n');
    rest = lines.pop();
    lines.forEach(function (l) {
      var ts = /"timestamp"\s*:\s*(\d+)/.exec(l);
      if (ts) {
        luna('com.webos.service.tvpower/power/responseScreenSaverRequest',
          { clientName: APP_ID, ack: Date.now() >= saverUntil, timestamp: +ts[1] });
      }
    });
  });
  child.on('exit', function () {
    if (saverChild === child) saverChild = null;
    if (Date.now() < saverUntil) setTimeout(function () { if (!saverChild && Date.now() < saverUntil) pauseSaver(saverUntil - Date.now()); }, 5000);
  });
}

var ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
// The devices an HDMI input can be set to, as in logos.js.
var DEVICES = ['ps5', 'ps4', 'ps3', 'ps2', 'ps1', 'xboxseries', 'xbox', 'xbox360', 'switch2', 'switch', 'wiiu', 'wii',
  'gamecube', 'n64', 'snes', 'nes', 'dreamcast', 'saturn', 'megadrive', 'genesis', 'atari', 'steamdeck', 'appletv',
  'shield', 'chromecast', 'googletv', 'firetv', 'roku', 'console', 'player', 'tv', 'hdmi'];

function str(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\s+|\s+$/g, '').slice(0, max) : '';
}

function num(v, min, max) { return typeof v === 'number' && isFinite(v) && v >= min && v <= max; }

/*
 * Checks a change to the config, field by field: an unknown field or a value
 * out of range refuses the whole change. Returns the cleaned change, or a
 * string saying what is wrong.
 */
function validate(body, keyNames) {
  var out = {};
  var fields = Object.keys(body);
  for (var i = 0; i < fields.length; i++) {
    var k = fields[i], v = body[k];
    if (k === 'clock') { if (v !== '24' && v !== '12') return 'clock'; out[k] = v; }
    else if (k === 'clockStyle') { if (CLOCK_STYLES.indexOf(v) === -1) return 'clockStyle'; out[k] = v; }
    else if (k === 'clockSize') { if (CLOCK_SIZES.indexOf(v) === -1) return 'clockSize'; out[k] = v; }
    // The clock and weather on the left, as always, or on the right.
    else if (k === 'clockSide') { if (v !== 'left' && v !== 'right') return 'clockSide'; out[k] = v; }
    else if (k === 'cityTime') { if (typeof v !== 'boolean') return 'cityTime'; out[k] = v; }
    else if (k === 'units') { if (v !== 'c' && v !== 'f') return 'units'; out[k] = v; }
    else if (k === 'tileStyle') { if (['text', 'logo', 'icon'].indexOf(v) === -1) return 'tileStyle'; out[k] = v; }
    // Names under logos and icons: all of them, the selected one's only, or none.
    else if (k === 'labels') { if (['all', 'selected', 'none'].indexOf(v) === -1) return 'labels'; out[k] = v; }
    else if (k === 'twoRows') { if (typeof v !== 'boolean') return 'twoRows'; out[k] = v; }
    // Where the lower row starts among the tiles: one number, so never a third row.
    else if (k === 'rowBreak') { if (v !== null && (typeof v !== 'number' || v % 1 || v < 0 || v > MAX_TILES)) return 'rowBreak'; out[k] = v; }
    else if (k === 'veil') { if (!num(v, 0, 100)) return 'veil'; out[k] = Math.round(v); }
    // The clock and weather may fade away; a tile never under 10, or the remote's choice could not be seen.
    else if (k === 'clockOpacity' || k === 'weatherOpacity') { if (!num(v, 0, 100)) return k; out[k] = Math.round(v); }
    else if (k === 'tilesOpacity' || k === 'selectedOpacity') { if (!num(v, 10, 100)) return k; out[k] = Math.round(v); }
    else if (k === 'openAtPowerOn') { if (typeof v !== 'boolean') return 'openAtPowerOn'; out[k] = v; }
    else if (k === 'keepInMemory') { if (typeof v !== 'boolean') return 'keepInMemory'; out[k] = v; }
    else if (k === 'tvInput') { if (typeof v !== 'boolean') return 'tvInput'; out[k] = v; }
    else if (k === 'homeOnly') { if (typeof v !== 'boolean') return 'homeOnly'; out[k] = v; }
    // The Home's open apps button; off, as before 1.0.7, and then the TV is not even asked.
    else if (k === 'openApps') { if (typeof v !== 'boolean') return 'openApps'; out[k] = v; }
    // The tile selected when the Home opens: the last one opened, as up to 1.0.8, or the first.
    else if (k === 'startTile') { if (v !== 'last' && v !== 'first') return 'startTile'; out[k] = v; }
    // The gear at the end of the row; the settings stay at the TV's address from a phone.
    else if (k === 'hideGear') { if (typeof v !== 'boolean') return 'hideGear'; out[k] = v; }
    else if (k === 'hideTilesAfter') { if ([0, 10, 30, 60, 300].indexOf(v) === -1) return 'hideTilesAfter'; out[k] = v; }
    else if (k === 'port') { if (typeof v !== 'number' || v % 1 || v < 1024 || v > 65535) return 'port'; out[k] = v; }
    // One the app carries, or a picture uploaded.
    else if (k === 'preset') { if (PRESETS.indexOf(v) === -1 && mineIds().indexOf(v) === -1) return 'preset'; out[k] = v; }
    else if (k === 'randomBackground') { if (typeof v !== 'boolean') return 'randomBackground'; out[k] = v; }
    else if (k === 'videoBackground') { if (typeof v !== 'boolean' || (v && !videoStored())) return 'videoBackground'; out[k] = v; }
    else if (k === 'backgroundEvery') { if ([0, 0.5, 1, 5, 10, 30, 60].indexOf(v) === -1) return 'backgroundEvery'; out[k] = v; }
    // The backgrounds a random pick may use, each once: the app's own and the pictures uploaded.
    else if (k === 'backgroundPool') {
      var ids = PRESETS.concat(mineIds());
      if (v !== null && (!Array.isArray(v) || v.length > ids.length || v.some(function (b, j) {
        return ids.indexOf(b) === -1 || v.indexOf(b) !== j;
      }))) return 'backgroundPool';
      out[k] = v;
    }
    else if (k === 'key') {
      if (v !== 'none' && v !== 'home' && keyNames.indexOf(v) === -1) return 'key';
      out[k] = v;
    } else if (k === 'weather') {
      if (v === null) { out[k] = null; continue; }
      if (!v || typeof v !== 'object' || !num(v.lat, -90, 90) || !num(v.lon, -180, 180) || !str(v.name, 80)) return 'weather';
      out[k] = { name: str(v.name, 80), lat: v.lat, lon: v.lon };
    } else if (k === 'tiles') {
      if (Object.prototype.toString.call(v) !== '[object Array]' || v.length > MAX_TILES) return 'tiles';
      var tiles = [], seen = {};
      for (var j = 0; j < v.length; j++) {
        var t = v[j];
        if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !ID_RE.test(t.id) || seen[t.id] || !str(t.title, 40)) return 'tiles';
        seen[t.id] = true;
        var tile = { id: t.id, title: str(t.title, 40) };
        if (t.device !== undefined) {
          if (!isInput(t.id) || DEVICES.indexOf(t.device) === -1) return 'tiles';
          tile.device = t.device;
        }
        if (isWeb(t.id) || t.url !== undefined) {
          if (!isWeb(t.id) || !webUrl(t.url)) return 'tiles';
          tile.url = t.url;
        }
        // A logo or icon chosen for the tile; without one, Lightkeeper picks it. One it does not know,
        // such as an uploaded logo taken away in another page or lost going back to 1.0.9, is dropped:
        // refusing it refused every save of the tiles.
        if (typeof t.logo === 'string' && (has(CATALOG, t.logo) || has(myLogos(), t.logo))) tile.logo = t.logo;
        tiles.push(tile);
      }
      out[k] = tiles;
    } else {
      return k;
    }
  }
  return out;
}

/* ---------- PIN ---------- */

function pinHash(pin, salt) { return crypto.createHash('sha256').update(salt + ':' + pin).digest('hex'); }

// Compared in time that depends only on the length: node 0.12 has no timingSafeEqual.
function same(a, b) {
  var diff = a.length ^ b.length;
  for (var i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Five wrong PINs in a row lock the page for a minute, for everyone.
var pinFails = 0, pinLockedUntil = 0;

function pinOk(req) {
  if (!config.pin) return true;
  if (Date.now() < pinLockedUntil) return false;
  var given = String(req.headers['x-lightkeeper-pin'] || '');
  if (given && same(pinHash(given, config.pin.salt), config.pin.hash)) { pinFails = 0; return true; }
  if (given && ++pinFails >= 5) { pinFails = 0; pinLockedUntil = Date.now() + 60000; }
  return false;
}

/* ---------- what the TV has ---------- */

var appsCache = null, appsAt = 0, appsAsked = false;

function listApps(cb) {
  if (appsCache && Date.now() - appsAt < 60000) return cb(appsCache);
  luna('com.webos.applicationManager/listApps', {}, function (r) {
    if (r && r.apps && r.apps.length) { appsCache = r.apps; appsAt = Date.now(); }
    cb(r && r.apps && r.apps.length ? r.apps : appsCache);
  });
}

function isInput(id) { return /^com\.webos\.app\.(hdmi|livetv$)/.test(id); }

// The tiles whose app the TV does not list (#19): the Home leaves them out, the settings keep
// them, so a tile comes back with its app. None while the list is not known; never an input,
// Live TV, a web page or a Home Assistant tile.
function appsGone(tiles, apps) {
  if (!apps) return [];
  var on = {};
  apps.forEach(function (a) { if (a) on[a.id] = true; });
  return (tiles || []).map(function (t) { return t.id; }).filter(function (id) {
    return !on[id] && !isInput(id) && !/^(web|ha)\./.test(id);
  });
}

// The logos and icons Lightkeeper draws, by name, from logos.js itself: a tile may pick one.
var CATALOG = (function () {
  var names = {}, ctx = {};
  try {
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'logos.js'), 'utf8'), ctx);
    [ctx.SIMPLE_ICONS, ctx.IMMAGINI, ctx.ICONE].forEach(function (t) { Object.keys(t || {}).forEach(function (k) { names[k] = true; }); });
  } catch (e) { console.log('logos.js: ' + e.message); }
  return names;
})();

// A tile that opens a web page in the TV's browser: an id of its own, and an http or
// https address, as logos.js's indirizzoWeb checks it for the page.
function isWeb(id) { return /^web\.[a-z0-9]{1,16}$/.test(id); }
function webUrl(u) {
  return typeof u === 'string' && u.length <= 500 &&
    /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?([\/?#][^\s<>"'\\]*)?$/.test(u);
}

// The apps a tile can open: those on the Home screen, by title.
function appChoices(apps) {
  return (apps || []).filter(function (a) {
    return a && ID_RE.test(a.id || '') && a.visible !== false && a.id !== APP_ID &&
      !isInput(a.id) && !/^com\.webos\.app\.container/.test(a.id);
  }).map(function (a) { return { id: a.id, title: a.title || a.id }; })
    .sort(function (x, y) { return x.title.toLowerCase() < y.title.toLowerCase() ? -1 : 1; });
}

// Those, and the TV's own Settings (#28), which LG's list is thought to mark hidden: the first of its two ids the
// TV lists, unless one is there already. Only to add a tile: not for the open apps or the first start's tiles.
var TV_SETTINGS = ['com.palm.app.settings', 'com.webos.app.settings'];
function tileChoices(apps) {
  var choices = appChoices(apps);
  if (choices.some(function (c) { return TV_SETTINGS.indexOf(c.id) !== -1; })) return choices;
  var id = TV_SETTINGS.filter(function (i) { return (apps || []).some(function (a) { return a && a.id === i; }); })[0];
  // Not the TV's title, likely just "Settings", as Lightkeeper's gear.
  return id ? appChoices(apps.concat({ id: id, title: 'LG Settings' })) : choices;
}

// The HDMI inputs by the names given them on the TV, then Live TV.
function inputChoices(apps, cb) {
  luna('com.webos.service.eim/getAllInputStatus', {}, function (r) {
    var out = [];
    ((r && r.devices) || []).forEach(function (d) {
      var id = d.appId || ('com.webos.app.' + String(d.id || '').toLowerCase().replace(/_/g, ''));
      if (/^com\.webos\.app\.hdmi\d$/.test(id)) out.push({ id: id, title: str(d.label, 40) || String(d.id) });
    });
    if (!out.length) {
      (apps || []).forEach(function (a) { if (/^com\.webos\.app\.hdmi\d$/.test(a.id)) out.push({ id: a.id, title: a.title || a.id }); });
    }
    out.sort(function (x, y) { return x.id < y.id ? -1 : 1; });
    (apps || []).forEach(function (a) { if (a.id === 'com.webos.app.livetv') out.push({ id: a.id, title: a.title || 'Live TV' }); });
    cb(out);
  });
}

// The keys of KEYS this TV's own key filters name.
var tvKeys = null;
function keysOnTv() {
  if (tvKeys) return tvKeys;
  var src = '';
  try {
    fs.readdirSync(KEY_FILTERS).forEach(function (f) {
      if (/\.js$/.test(f)) src += fs.readFileSync(path.join(KEY_FILTERS, f), 'utf8');
    });
  } catch (e) { return []; }
  tvKeys = KEYS.filter(function (k) { return src.indexOf(k.symbol) !== -1; });
  return tvKeys;
}

function keyNames() { return keysOnTv().map(function (k) { return k.key; }); }

// The file an app's icon is in, from listApps only, so no other path is ever read.
// The largest first: on our C1, extraLargeIcon is 192 px where an app lists it, largeIcon
// 130 (96 for LG's own apps). Made white from the 192 px one, the edges come out cleaner.
function iconFile(apps, id) {
  var a = null;
  (apps || []).forEach(function (x) { if (x.id === id) a = x; });
  if (!a) return null;
  var names = [a.extraLargeIcon, a.largeIcon, a.icon].filter(function (n) { return typeof n === 'string' && n; });
  for (var i = 0; i < names.length; i++) {
    var n = names[i].charAt(0) === '$' ? names[i].slice(1) : names[i];
    var tries = n.charAt(0) === '/' ? [n] : [path.join(a.folderPath || '', n), path.join(a.folderPath || '', 'hd1080', n)];
    for (var j = 0; j < tries.length; j++) {
      if (/\.(png|jpe?g|webp)$/i.test(tries[j]) && fs.existsSync(tries[j])) return tries[j];
    }
  }
  return null;
}

// The wired or Wi-Fi address before any other (a TV may also have Wi-Fi Direct up).
function lanAddress() {
  var nets = os.networkInterfaces(), found = '';
  var rank = function (n) { return /^eth/.test(n) ? 0 : /^wlan/.test(n) ? 1 : 2; };
  Object.keys(nets).sort(function (a, b) { return rank(a) - rank(b); }).forEach(function (name) {
    (nets[name] || []).forEach(function (a) {
      if (!found && !a.internal && (a.family === 'IPv4' || a.family === 4)) found = a.address;
    });
  });
  return found;
}

/* ---------- the remote key, through GlassHouse ---------- */

function readRemoteKeys() {
  try {
    var j = JSON.parse(fs.readFileSync(REMOTE_KEYS, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) { return {}; }
}

/*
 * Points the chosen key at Lightkeeper, and takes it off any other key, leaving
 * every key GlassHouse set alone. The map file is GlassHouse's, rewritten as it
 * writes it; the configd value is what its filter reads, so a change applies at
 * once where the filter is in the compositor's chain. Where it is not yet (no
 * key ever set in GlassHouse), GlassHouse is restarted, and puts it there a
 * minute later. cb(state): 'off', 'active', 'pending', 'noglasshouse', 'unsupported' or 'failed'.
 */
function applyKey(key, cb) {
  if (!fs.existsSync(path.join(TVWEB, 'tvweb.js'))) return cb(key === 'none' ? 'off' : 'noglasshouse');
  // No LG key filters, as on webOS 3: nothing would read the key map (issue #3),
  // and an entry an earlier version wrote there is taken out.
  if (key !== 'none' && !fs.existsSync(KEY_FILTERS)) return applyKey('none', function () { cb('unsupported'); });
  var j = readRemoteKeys();
  var keys = j.keys && typeof j.keys === 'object' ? j.keys : {};
  var before = JSON.stringify([keys, j.home || '']);
  Object.keys(keys).forEach(function (k) { if (keys[k] === APP_ID) delete keys[k]; });
  var home = j.home === APP_ID ? '' : (typeof j.home === 'string' ? j.home : '');
  if (key === 'home') home = APP_ID;
  else if (key !== 'none') keys[key] = APP_ID;
  if (JSON.stringify([keys, home]) !== before) {
    var starting = typeof j.starting === 'string' ? j.starting : '';
    try {
      if (!Object.keys(keys).length && !home && !starting) {
        try { fs.unlinkSync(REMOTE_KEYS); } catch (e) {}
      } else {
        var out = { keys: keys, updated: new Date().toISOString() };
        if (home) out.home = home;
        if (starting) out.starting = starting;
        writeAtomic(REMOTE_KEYS, JSON.stringify(out, null, 2) + '\n', 420);
      }
    } catch (e) {
      log('remote keys: ' + e.message);
      return cb('failed');
    }
    var value = { keys: keys };
    if (home) value.home = home;
    if (starting) value.starting = starting;
    var configs = {};
    configs[REMOTE_KEYS_VALUE] = value;
    return luna('com.webos.service.config/setConfigs', { configs: configs }, function () { keyState(key, true, cb); });
  }
  keyState(key, false, cb);
}

function keyState(key, changed, cb) {
  if (key === 'none') return cb('off');
  luna('com.webos.service.config/getConfigs', { configNames: [CHAIN] }, function (r) {
    var list = (r && r.configs && r.configs[CHAIN]) || [];
    var inChain = list.some ? list.some(function (e) { return e && e.file === FILTER_FILE; }) : false;
    if (inChain) return cb('active');
    if (!r) return cb('failed');
    if (changed) execFile(path.join(TVWEB, 'tvwebctl'), ['restart'], { timeout: 30000 }, function () {});
    cb('pending');
  });
}

/* ---------- the Home key read from the remote, on webOS 2 and 3 ---------- */

/*
 * Without LG's key filters (webOS 2 and 3, applyKey: unsupported) GlassHouse cannot hand the
 * Home key over. The idea is HomeKeyBridge's, by Deko1988uwu (knives69 on GitHub): read the
 * remote's devices in /dev/input as they are, without EVIOCGRAB, so LG still gets every key and
 * the remote works as before if this stops, and open Lightkeeper on a Home press. Each device is
 * read by a cat of its own: node 0.10 (webOS 2) and 0.12 (webOS 3) read a device only in their
 * thread pool, whose four threads a read waiting for a key would keep for good, while a pipe is
 * read by the event loop. A device that goes, as a Magic Remote may, ends its cat; the list is
 * read again every few seconds. Off on webOS 4 and later, where GlassHouse has the key and
 * Lightkeeper would open twice: the TV is asked its webOS version too, as a later webOS may keep
 * its filters elsewhere (webOS 11 is not tried). With KEY_TEST present, a test on any webOS and
 * whatever the key: the presses are logged and nothing opens, until the file goes or the TV
 * starts again, which empties /tmp.
 */
var INPUT_DEVICES = process.env.LIGHTKEEPER_INPUT_DEVICES || '/proc/bus/input/devices';
var DEV_INPUT = process.env.LIGHTKEEPER_DEV_INPUT || '/dev/input';
var CAT = process.env.LIGHTKEEPER_CAT || '/bin/cat';
var KEY_TEST = process.env.LIGHTKEEPER_KEY_TEST || '/tmp/lightkeeper.keytest';
var REMOTE_EVERY = +process.env.LIGHTKEEPER_REMOTE_EVERY || 5000;
// The codes HomeKeyBridge takes for Home: KEY_LEFTMETA, KEY_HOMEPAGE and 0x305, LG's own.
var HOME_CODES = [125, 172, 773];
var EV_KEY = 1;
// A Home press this soon after the one that opened Lightkeeper is the same press on two
// devices, or one more while it is on its way: not sent again.
var PRESS_GAP = 1500;
// 'open' (webOS 2 and 3, key on Home), 'test' or '' (off); readers by event name: {child, name, since}.
var remoteMode = '', remoteReaders = {}, remoteFailed = {}, remoteSaid = 'off', lastHome = 0;
var keyFilters = null, webosMajor = 0, webosAsks = 0, webosAsking = false, eventBytes = 0;

// Bit n of a bitmap as the kernel writes it in /proc: hex words, the highest first, of `bits`
// bits each, 32 for a 32-bit reader even on a 64-bit kernel.
function hasBit(words, n, bits) {
  var w = words[words.length - 1 - Math.floor(n / bits)] || '', d = w.length - 1 - Math.floor(n % bits / 4);
  return d >= 0 && (parseInt(w.charAt(d), 16) >> n % 4 & 1) === 1;
}

// The devices to read in the text of /proc/bus/input/devices, [{event, name}]: those whose keys
// include a Home code or, when none does, those with keys named as LG's remotes ("LGE RCU", "LGE M-RCU").
function homeDevices(text, bits) {
  var words = function (b, what) { var m = new RegExp('^B: ' + what + '=(.*)$', 'm').exec(b); return m ? m[1].trim().split(/\s+/) : []; };
  var all = String(text).split(/\n\s*\n/).map(function (b) {
    var ev = /^H: Handlers=(?:.* )?(event\d+)\b/m.exec(b), keys = words(b, 'KEY');
    return ev && hasBit(words(b, 'EV'), EV_KEY, bits) && { event: ev[1], name: (/^N: Name="(.*)"$/m.exec(b) || [])[1] || '',
      home: HOME_CODES.some(function (c) { return hasBit(keys, c, bits); }) };
  }).filter(Boolean);
  var home = all.filter(function (d) { return d.home; });
  return (home.length ? home : all.filter(function (d) { return /\bRCU\b/.test(d.name); }))
    .map(function (d) { return { event: d.event, name: d.name }; });
}

// The size of an input_event for the program that reads it: two times of a long each, then type,
// code and value, so 16 bytes for a 32-bit program, 24 for a 64-bit one. From the class in the
// ELF header of that program (cat), or node's own when the header cannot be read.
function eventSize(head, arch) {
  if (head && head.length > 4 && head[0] === 0x7f && head.toString('ascii', 1, 4) === 'ELF') return head[4] === 2 ? 24 : 16;
  return /64/.test(arch) ? 24 : 16;
}

function fileHead(file) {
  var b = Buffer.alloc ? Buffer.alloc(5) : new Buffer(5), fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { return null; }
  try { return fs.readSync(fd, b, 0, 5, 0) === 5 ? b : null; } catch (e) { return null; } finally { fs.closeSync(fd); }
}

// The keys pressed in what a device gave, events of `size` bytes, little-endian as on the TVs: the
// codes of key events of value 1. Value 2 is a repeat while the key is held, 0 its release. Also
// the bytes left over, the start of an event that comes in two pieces.
function keyPresses(buf, size) {
  var codes = [], i = 0, at;
  for (; i + size <= buf.length; i += size) {
    at = i + size - 8;
    if (buf.readUInt16LE(at) === EV_KEY && buf.readInt32LE(at + 4) === 1) codes.push(buf.readUInt16LE(at + 2));
  }
  return { codes: codes, rest: buf.slice(i) };
}

function remoteWanted(test, filters, webos, key) {
  if (test) return 'test';
  return !filters && webos > 0 && webos < 4 && key === 'home' ? 'open' : '';
}

// Logged when it changes only, as the list of devices read.
function remoteNote(what) {
  if (what !== remoteSaid) log('remote: ' + what);
  remoteSaid = what;
}

// The webOS version's first number, from the TV, asked until it answers or 30 times.
function askWebos() {
  if (webosMajor || webosAsking || webosAsks >= 30) return;
  webosAsking = true;
  luna('com.webos.service.tv.systemproperty/getSystemInfo', { keys: ['sdkVersion'] }, function (r) {
    webosAsking = false;
    var m = /^(\d+)\./.exec(String(r && r.sdkVersion || ''));
    if (m) { webosMajor = +m[1]; return remoteTick(); }
    if (++webosAsks === 30) log('remote: the TV does not say its webOS version, so the Home key is not read');
  });
}

function remoteDevices() {
  var text = null;
  try { text = fs.readFileSync(INPUT_DEVICES, 'utf8'); } catch (e) {}
  if (text !== null) return homeDevices(text, /64/.test(process.arch) ? 64 : 32);
  return [1, 2, 3, 4].map(function (n) { return { event: 'event' + n, name: '' }; })
    .filter(function (d) { return fs.existsSync(path.join(DEV_INPUT, d.event)); });
}

function where(d) { return d.event + (d.name ? ' (' + d.name + ')' : ''); }

// With Lightkeeper already in front, a launch is a relaunch, as GlassHouse's on webOS 4 and later.
function homePressed(d, code) {
  var now = Date.now(), what = 'remote: Home ' + code + ' on ' + where(d);
  if (now - lastHome < PRESS_GAP) return log(what + ', ' + (now - lastHome) + ' ms after the last: not again' + (remoteMode === 'open' ? '' : ' (test)'));
  lastHome = now;
  if (remoteMode !== 'open') return log(what + ': nothing opened (test)');
  log(what + ': opening Lightkeeper');
  if (!config.keepInMemory) return luna('com.webos.applicationManager/launch', { id: APP_ID });
  // As the boot hook's lancio: keepAlive (#29), unless Lightkeeper is in memory already.
  luna('com.webos.applicationManager/running', {}, function (r) {
    var there = ((r && r.running) || []).some(function (a) { return a && a.id === APP_ID; });
    luna('com.webos.applicationManager/launch', there ? { id: APP_ID } : { id: APP_ID, keepAlive: true });
  });
}

function readRemote(d) {
  var child = spawn(CAT, [path.join(DEV_INPUT, d.event)], { stdio: ['ignore', 'pipe', 'ignore'] });
  var r = remoteReaders[d.event] = { child: child, name: d.name, since: Date.now() }, rest = null;
  child.stdout.on('data', function (chunk) {
    var got = keyPresses(rest && rest.length ? Buffer.concat([rest, chunk]) : chunk, eventBytes);
    rest = got.rest;
    got.codes.forEach(function (c) {
      if (HOME_CODES.indexOf(c) !== -1) homePressed(d, c);
      else if (remoteMode === 'test') log('remote: key ' + c + ' on ' + where(d) + ' (test)');
    });
  });
  // Ended by itself: a device that cannot be read is tried again half a minute later, one that went
  // at the next look, if it is back.
  var end = function () {
    if (remoteReaders[d.event] !== r) return;
    delete remoteReaders[d.event];
    if (Date.now() - r.since >= 10000) return delete remoteFailed[d.event];
    if (!remoteFailed[d.event]) log('remote: ' + where(d) + ' cannot be read');
    remoteFailed[d.event] = Date.now();
  };
  child.on('error', end);
  child.on('exit', end);
}

function stopRemote(event) {
  var r = remoteReaders[event];
  delete remoteReaders[event];
  if (r) r.child.kill();
}

// Every REMOTE_EVERY ms, at a change of the key and once the webOS version is known.
function remoteTick() {
  var test = fs.existsSync(KEY_TEST);
  if (keyFilters === null) keyFilters = fs.existsSync(KEY_FILTERS);
  if (!test && !keyFilters && config.key === 'home') askWebos();
  remoteMode = remoteWanted(test, keyFilters, webosMajor, config.key);
  if (remoteMode && !eventBytes && fs.existsSync(CAT)) eventBytes = eventSize(fileHead(CAT), process.arch);
  hookTick();
  var cat = !!remoteMode && !hookOn && fs.existsSync(CAT), want = {};
  (cat ? remoteDevices() : []).forEach(function (d) { want[d.event] = d; });
  Object.keys(remoteReaders).forEach(function (e) { if (!want[e] || want[e].name !== remoteReaders[e].name) stopRemote(e); });
  Object.keys(want).forEach(function (e) {
    if (!remoteReaders[e] && Date.now() - (remoteFailed[e] || 0) >= 30000) readRemote(want[e]);
  });
  var list = Object.keys(want).sort().map(function (e) { return where(want[e]); });
  if (!remoteMode) return remoteNote('off');
  if (hookOn) return remoteNote('the key hook has the Home key, not read');
  remoteNote((!cat ? 'no ' + CAT + ' to read with' : list.length ? 'reading ' + list.join(', ') + ', events of ' + eventBytes + ' bytes' :
    'no remote with a Home key in ' + INPUT_DEVICES) + (remoteMode === 'test' ? '; a test: nothing opens' : ''));
}

// The key's word for the settings: 'hooked' while the key hook has it, 'reading' while the remote is read for it.
function keyWord() { return remoteMode === 'open' && hookOn ? 'hooked' : remoteMode === 'open' && Object.keys(remoteReaders).length ? 'reading' : keyStatus; }

/* ---------- the Home key for Lightkeeper alone, on webOS 2 and 3 ---------- */

/*
 * "Home only opens Lightkeeper" (homeOnly), off by default. The method of Hearth's "Map home button"
 * (src/homehook/homehook.sh and src/lib/homekeycore.ts, github.com/rudra-avatar/Hearth, MIT): Input
 * Hook's library, libinputhookpp.so, is put into LG's input processes by ezinject, both carried
 * unchanged in homehook/ (see THIRD-PARTY.md), and an entry in Input Hook's keybinds.json makes it
 * take the Home key from LG and run a command. The same processes, logs and marker as Hearth and
 * Input Hook: where either has started the hook already in this boot, it is not started again, and
 * the file is shared, so only Lightkeeper's own entries are ever written or taken out, never the
 * file. Its entry opens Lightkeeper while the app is there, else LG's Home (LG_HOME_SCRIPT), so one
 * left behind never leaves the key dead. The hook lives in memory only: off, the entries go and the
 * hook, still there until the TV restarts, passes every key on. The cat stops only once a hook says
 * it started and the entries are Lightkeeper's.
 */
var KEYBINDS = process.env.LIGHTKEEPER_KEYBINDS || '/home/root/.config/lginputhook/keybinds.json';
var PROC = process.env.LIGHTKEEPER_PROC || '/proc';
var HOOK_TMP = process.env.LIGHTKEEPER_HOOK_TMP || '/tmp';
var EZINJECT = process.env.LIGHTKEEPER_EZINJECT || path.join(HERE, 'homehook', 'ezinject');
var HOOK_LIB = path.join(HERE, 'homehook', 'libinputhookpp.so');
var HOOK_MARK = path.join(HOOK_TMP, 'inputhook'); // Input Hook's and Hearth's
var OWN_HOOK = path.join(HOOK_TMP, 'lightkeeper.hook'); // "name pid" of each process Lightkeeper put it in
var LG_HOME_SCRIPT = path.join(DATA, 'lghome.sh');
// Hearth's processes; LG's three Home codes (773 RF_HOME, 774 HOME_US, 125 HOME), as Hearth's guard binds them.
var HOOK_TARGETS = ['RELEASE', 'lginput2', 'micomservice', 'tvservice', 'testapp'];
var HOOK_CODES = ['773', '774', '125'];
// 'off', 'starting', 'on', 'other' (another app's hook), 'taken' (a Home code is another app's),
// 'unreadable' (keybinds.json left alone) or 'failed'.
var hookState = 'off', hookOn = false, hookSince = 0, hookTried = null, hookTidy = true;

// Only what setBinds writes: an entry set by hand to open Lightkeeper, as the README's for lginputhook, is not.
function isOurs(b) { return !!b && b.action === 'exec' && String(b.command).indexOf(LG_HOME_SCRIPT) !== -1; }

// Full paths: the hook runs it from LG's process, whose PATH is not known.
function hookCommand() {
  // Kept in memory (#29): the boot hook's script says, at each press, what to launch it with.
  var params = (config || loadConfig()).keepInMemory ? "\"$(/bin/sh '" + path.join(HERE, 'lightkeeper-init') + "' --launch " + APP_ID + ')"' : "'{\"id\":\"" + APP_ID + "\"}'";
  return "if [ -f '" + APP_DIR + "/appinfo.json' ]; then " + LUNA_SEND + " -n 1 luna://com.webos.applicationManager/launch " +
    params + "; else /bin/sh '" + LG_HOME_SCRIPT + "'; fi";
}

/*
 * Lightkeeper's entries put in (on) or taken out of keybinds.json, every other entry as it was. With a
 * Home code another app has, none are put in: that one is left to it. Returns {mine, taken}, or null
 * when the file cannot be read or written: then nothing is written, or the buttons set in Input Hook or
 * Hearth would be lost (Hearth's parseKeybinds).
 */
function setBinds(on) {
  var text = null, binds = {}, mode = 420;
  try { text = fs.readFileSync(KEYBINDS, 'utf8'); mode = fs.statSync(KEYBINDS).mode & 511; } catch (e) { if (e.code !== 'ENOENT') return null; }
  if (text === null && !on) return { mine: 0, taken: false };
  if (text !== null && text.replace(/\s+/g, '')) {
    try { binds = JSON.parse(text); } catch (e) { return null; }
    if (!binds || typeof binds !== 'object' || Array.isArray(binds)) return null;
  }
  var before = JSON.stringify(binds), want = { action: 'exec', command: hookCommand() }, out = { mine: 0, taken: false };
  out.taken = on && HOOK_CODES.some(function (c) { return binds[c] && !isOurs(binds[c]); });
  if (out.taken) on = false;
  Object.keys(binds).forEach(function (k) {
    if (isOurs(binds[k]) && !(on && HOOK_CODES.indexOf(k) !== -1 && JSON.stringify(binds[k]) === JSON.stringify(want))) delete binds[k];
  });
  if (on) HOOK_CODES.forEach(function (c) { binds[c] = want; out.mine++; });
  if (JSON.stringify(binds) !== before) {
    [path.dirname(path.dirname(KEYBINDS)), path.dirname(KEYBINDS)].forEach(function (d) { try { fs.mkdirSync(d); } catch (e) {} });
    try { writeAtomic(KEYBINDS, JSON.stringify(binds), mode); } catch (e) { log('home key: ' + e.message); return null; }
    log('home key: ' + (on ? 'entries for Lightkeeper in ' : 'Lightkeeper\'s entries taken out of ') + KEYBINDS);
  }
  return out;
}

/*
 * LG's Home, which webOS 3 shows over the app in front and has no app for: one Home press (773, as
 * Hearth's lghome.sh) written to the remote's device, a device named as a remote first. The hook sits
 * before that device and lets it through. Kept in DATA, which the TV's own removal of the app leaves.
 */
function lgHomeScript() {
  var d = remoteDevices().sort(function (a, b) { return (/RCU/.test(b.name) ? 1 : 0) - (/RCU/.test(a.name) ? 1 : 0); })[0];
  if (!d || !eventBytes) return;
  var ev = function (type, code, value) {
    var b = Buffer.alloc ? Buffer.alloc(eventBytes) : new Buffer(eventBytes);
    if (!Buffer.alloc) b.fill(0);
    b.writeUInt16LE(type, eventBytes - 8); b.writeUInt16LE(code, eventBytes - 6); b.writeInt32LE(value, eventBytes - 4);
    return b;
  };
  var bytes = Buffer.concat([ev(1, 773, 1), ev(0, 0, 0), ev(1, 773, 0), ev(0, 0, 0)]), esc = '';
  for (var i = 0; i < bytes.length; i++) esc += '\\' + ('00' + bytes[i].toString(8)).slice(-3);
  var text = '#!/bin/sh\n# LG\'s Home, written by Lightkeeper: one Home press on ' + where(d) + '.\nprintf \'' + esc + '\' > ' + path.join(DEV_INPUT, d.event) + '\n';
  var now = null;
  try { now = fs.readFileSync(LG_HOME_SCRIPT, 'utf8'); } catch (e) {}
  if (now === text) return;
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, 448);
  writeAtomic(LG_HOME_SCRIPT, text, 448);
}

function hookLog(name) { return path.join(HOOK_TMP, 'lginput-hook-' + name + '.log'); }
function hookReady(name) { try { return /InputHook initialized/.test(fs.readFileSync(hookLog(name), 'utf8')); } catch (e) { return false; } }

// The processes Lightkeeper put the hook in, {pid: {name, at, n}}, read back after a restart of the
// server, as for an update: none of them gets it twice.
function ownHook() {
  var t = {};
  try {
    fs.readFileSync(OWN_HOOK, 'utf8').split('\n').forEach(function (l) {
      var m = /^(\S+) (\d+)$/.exec(l);
      if (m) t[m[2]] = { name: m[1], at: 0, n: 2 };
    });
  } catch (e) {}
  return t;
}

/*
 * Into each of Hearth's processes once, and once more if its log does not say it started within 10 s,
 * as Hearth does. One that started again, as after standby, has a new pid and gets it again. After
 * three minutes, while every process it went into is still there and started, /proc is not read.
 * True once one has started.
 */
function injectHook() {
  var pids = Object.keys(hookTried), now = Date.now();
  // For three minutes after turning on or a start, as Hearth watches at boot, /proc is read at each look.
  if (now - hookSince >= 180000 && pids.length && pids.every(function (p) { return fs.existsSync(path.join(PROC, p)) && hookReady(hookTried[p].name); })) return true;
  var targets = {};
  try {
    fs.readdirSync(PROC).forEach(function (p) {
      if (!/^\d+$/.test(p)) return;
      var c = '';
      try { c = fs.readFileSync(path.join(PROC, p, 'comm'), 'utf8').trim(); } catch (e) {}
      if (HOOK_TARGETS.indexOf(c) !== -1) targets[p] = c;
    });
  } catch (e) {}
  pids.forEach(function (p) { if (!targets[p]) delete hookTried[p]; });
  try { fs.chmodSync(EZINJECT, 493); } catch (e) {}
  Object.keys(targets).forEach(function (pid) {
    var name = targets[pid], t = hookTried[pid] || { name: name, at: 0, n: 0 };
    if (t.n >= 2 || t.n && (now - t.at < 10000 || hookReady(name))) return;
    hookTried[pid] = { name: name, at: now, n: t.n + 1 };
    try {
      fs.writeFileSync(hookLog(name), '');
      var out = fs.openSync(path.join(HOOK_TMP, 'ezinject-' + name + '.log'), 'w');
      var child = spawn(EZINJECT, ['-l', hookLog(name), pid, HOOK_LIB], { stdio: ['ignore', out, out], detached: true });
      child.on('error', function (e) { log('home key: ezinject: ' + e.message); });
      child.unref();
      fs.closeSync(out);
      log('home key: putting the key hook in ' + name + ' (' + pid + ')');
    } catch (e) { log('home key: ' + e.message); }
  });
  try {
    fs.writeFileSync(OWN_HOOK, Object.keys(hookTried).map(function (p) { return hookTried[p].name + ' ' + p + '\n'; }).join(''));
  } catch (e) {}
  return Object.keys(hookTried).some(function (p) { return hookReady(hookTried[p].name); });
}

// At each remoteTick: the entries and the hook as the switch says.
function hookTick() {
  var was = hookState, b, ready;
  if (!(config.homeOnly && config.key === 'home') || keyFilters) {
    hookOn = false; hookState = 'off';
    if (hookTidy || was !== 'off') { hookTidy = false; setBinds(false); }
  } else if (remoteMode === 'open') {
    if (was === 'off') hookSince = Date.now();
    if (!hookTried) hookTried = ownHook();
    hookTidy = true;
    b = setBinds(true);
    if (!b) { hookOn = false; hookState = 'unreadable'; }
    else if (b.taken) { hookOn = false; hookState = 'taken'; }
    else {
      lgHomeScript();
      // Started in this boot by Input Hook or Hearth: theirs is used, and no second one put in.
      if (!Object.keys(hookTried).length && fs.existsSync(HOOK_MARK) && HOOK_TARGETS.some(hookReady)) { ready = true; hookState = 'other'; }
      else {
        ready = injectHook();
        if (ready) { try { fs.writeFileSync(HOOK_MARK, ''); } catch (e) {} }
        hookState = ready ? 'on' : Date.now() - hookSince < 180000 ? 'starting' : 'failed';
      }
      hookOn = ready && b.mine > 0;
    }
  }
  if (hookState !== was) log('home key: ' + hookState);
}

/* ---------- Lightkeeper among the TV's inputs ---------- */

/*
 * The call Hearth makes (src/lib/tvinput.ts), for an app whose appinfo.json has
 * supportGIP: eim's addDevice, and the same with deleteDevice to take it out.
 * Without pigImage eim crashes; mvpdIcon is needed on older webOS. Picked once in
 * the TV's list of inputs, a TV started from scratch opens Lightkeeper by itself,
 * as tried on a C1 with webOS 6.5.3 (30/10). A webOS 3.4 TV refused it to Hearth.
 */
var INPUT = { appId: APP_ID, pigImage: '', mvpdIcon: '', label: 'Lightkeeper', description: 'Lightkeeper home screen' };
// 'off', 'active', 'refused' (asked to add, not there after) or 'failed' (asked to take out, still there).
var inputStatus = 'off';

// Whether eim lists Lightkeeper among the inputs: cb(true or false), or cb(null) when it does not answer.
function inputListed(cb) {
  luna('com.webos.service.eim/getAllInputStatus', {}, function (r) {
    cb(r && r.devices && r.devices.some ? r.devices.some(function (d) { return d && d.appId === APP_ID; }) : null);
  });
}

// Added or taken out, then checked in eim's list; a TV that does not list it is taken at its answer.
// A refused add is taken out again, so nothing is left half done. cb(state), as inputStatus.
function applyInput(on, cb) {
  luna('com.webos.service.eim/' + (on ? 'addDevice' : 'deleteDevice'), INPUT, function (r) {
    inputListed(function (listed) {
      var there = listed === null ? (on ? !!r : !r) : listed;
      if (there === on) return cb(on ? 'active' : 'off');
      if (!on) return cb('failed');
      luna('com.webos.service.eim/deleteDevice', INPUT, function () { cb('refused'); });
    });
  });
}

// The status kept, and whether Lightkeeper is among the inputs after it: what the switch shows.
function setInputStatus(state) {
  if (state !== inputStatus) log('input: ' + state);
  inputStatus = state;
  return state === 'active' || state === 'failed';
}

/*
 * Put back at each start while on, as the key is: an update or the TV may have taken
 * it out. Not there and refused now, the switch goes off. Luna can be slow after a boot.
 */
function checkInput(tries) {
  if (!config.tvInput) return;
  inputListed(function (listed) {
    if (listed === null && tries < 10) return setTimeout(function () { checkInput(tries + 1); }, 15000);
    if (listed !== false) return;
    applyInput(true, function (state) {
      log('input: not in the TV\'s list at start, added again: ' + state);
      if (setInputStatus(state)) return;
      config.tvInput = false;
      try { saveConfig(); } catch (e) { log('config: ' + e.message); }
    });
  });
}

/* ---------- updates ---------- */

// The newest release, from an address that does not change, and the only place
// packages are taken from. For a test, a file update-test.json in DATA,
// {"manifest": "<url>"}, points to another manifest, and packages are then taken
// from beside it. It is not in the settings; the log says when it is in use.
var MANIFEST = 'https://github.com/chiotas/lightkeeper/releases/latest/download/lightkeeper.manifest.json';
var RELEASES = 'https://github.com/chiotas/lightkeeper/releases/';
var UPDATE_TEST = path.join(DATA, 'update-test.json');
// What update.sh last did: {state: installing, installed or failed, version, error, at}.
var UPDATE_STATUS = path.join(DATA, 'update.json');
var UPDATE_DIR = process.env.LIGHTKEEPER_UPDATE_DIR || '/tmp';
var CURL = process.env.LIGHTKEEPER_CURL || '/usr/bin/curl';
var UPDATER = process.env.LIGHTKEEPER_UPDATER || path.join(HERE, 'update.sh');
var MAX_IPK = 50 * 1024 * 1024;

// True when version b is newer than a: 1.0.10 after 1.0.9.
function newer(a, b) {
  var x = String(a).split('.'), y = String(b).split('.');
  for (var i = 0; i < Math.max(x.length, y.length); i++) {
    var p = +x[i] || 0, q = +y[i] || 0;
    if (p !== q) return q > p;
  }
  return false;
}

function updateSource() {
  var t = null;
  try { t = JSON.parse(fs.readFileSync(UPDATE_TEST, 'utf8')); } catch (e) {}
  if (t && typeof t.manifest === 'string' && /^(https?|file):\/\//.test(t.manifest)) {
    return { manifest: t.manifest, base: t.manifest.replace(/[^\/]*$/, ''), test: true };
  }
  return { manifest: MANIFEST, base: RELEASES, test: false };
}

// The manifest's text, checked: {version, url, sha256, size}, or what is wrong with it.
function readManifest(text, base) {
  var m = null;
  try { m = JSON.parse(text); } catch (e) {}
  if (!m || typeof m !== 'object') return 'the manifest of the latest version is not readable';
  if (typeof m.version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(m.version)) return 'the manifest has no version';
  var url = m.ipkUrl, sha = m.ipkHash && m.ipkHash.sha256, size = m.ipkSize;
  if (typeof url !== 'string' || url.indexOf(base) !== 0 || url.indexOf('..') !== -1) return 'the package is not from ' + base;
  if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return 'the manifest has no sha256';
  if (typeof size !== 'number' || size < 1 || size > MAX_IPK) return 'the manifest has no size';
  return { version: m.version, url: url, sha256: sha, size: size };
}

// The package as downloaded against the manifest: null when it matches, else why not.
function verifyIpk(file, m) {
  var b;
  try { b = fs.readFileSync(file); } catch (e) { return 'the package could not be read'; }
  if (b.length !== m.size) return 'the package is ' + b.length + ' bytes, the manifest says ' + m.size;
  if (crypto.createHash('sha256').update(b).digest('hex') !== m.sha256) return 'the package does not match the manifest\'s sha256';
  return null;
}

function curl(args, cb) {
  if (!fs.existsSync(CURL)) return cb(new Error('this TV has no curl'));
  execFile(CURL, ['-fsSL', '--max-time', '180'].concat(args), { maxBuffer: 1024 * 1024 }, cb);
}

// The latest version, asked at most every ten minutes unless an update needs it
// fresh, or the manifest to read has changed (update-test.json added or removed).
var latest = null, latestAt = 0, latestFrom = '';
function checkUpdate(fresh, cb) {
  var src = updateSource();
  if (!fresh && latest && src.manifest === latestFrom && Date.now() - latestAt < 600000) return cb(latest);
  if (src.test) log('update: test manifest ' + src.manifest);
  curl([src.manifest], function (err, out) {
    var r = err ? 'the latest version could not be read: ' + String(err.message).split('\n')[0] : readManifest(out, src.base);
    latest = typeof r === 'string' ? { error: r } : r;
    latestAt = Date.now();
    latestFrom = src.manifest;
    cb(latest);
  });
}

function updateState() {
  try { return JSON.parse(fs.readFileSync(UPDATE_STATUS, 'utf8')); } catch (e) { return null; }
}

function setUpdateState(state, version, error) {
  try {
    if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, 448);
    writeAtomic(UPDATE_STATUS, JSON.stringify({ state: state, version: version, error: error || '', at: Date.now() }) + '\n');
  } catch (e) { log('update: ' + e.message); }
}

/*
 * Downloads the newest package, checks its size and sha256 against the manifest,
 * and hands it to update.sh, detached: installing restarts this server, which must
 * not be what runs the install. update.sh runs from a copy outside the app, which
 * the install replaces. cb(error text) or cb(null, version).
 */
var updating = false;
function startUpdate(cb) {
  if (updating) return cb('an update is already under way');
  checkUpdate(true, function (m) {
    if (m.error) return cb(m.error);
    if (!newer(VERSION, m.version)) return cb('Lightkeeper ' + VERSION + ' is already the latest version');
    updating = true;
    var ipk = path.join(UPDATE_DIR, 'lightkeeper-update.ipk');
    try { fs.unlinkSync(ipk); } catch (e) {}
    log('update: downloading ' + m.version + ' from ' + m.url);
    curl(['-o', ipk, m.url], function (err) {
      var wrong = err ? 'the package could not be downloaded: ' + String(err.message).split('\n')[0] : verifyIpk(ipk, m);
      if (wrong) {
        updating = false;
        try { fs.unlinkSync(ipk); } catch (e) {}
        log('update: ' + wrong);
        setUpdateState('failed', m.version, wrong);
        return cb(wrong);
      }
      var script = path.join(UPDATE_DIR, 'lightkeeper-update.sh');
      try { fs.writeFileSync(script, fs.readFileSync(UPDATER), { mode: 448 }); } catch (e) { updating = false; return cb('update.sh: ' + e.message); }
      setUpdateState('installing', m.version);
      log('update: ' + m.version + ' checked, installing');
      var env = {};
      Object.keys(process.env).forEach(function (k) { env[k] = process.env[k]; });
      env.LIGHTKEEPER_STATUS = UPDATE_STATUS;
      spawn('/bin/sh', [script, ipk, m.version], { detached: true, stdio: 'ignore', env: env, cwd: '/' }).unref();
      cb(null, m.version);
    });
  });
}

function updateReply() {
  return {
    ok: true, current: VERSION, latest: latest && latest.version || null, error: latest && latest.error || null,
    available: !!(latest && latest.version && newer(VERSION, latest.version)), status: updateState(), test: updateSource().test
  };
}

/* ---------- first start, uninstall ---------- */

// The first start picks the usual apps this TV has, or its first few.
function pickTiles(cb) {
  listApps(function (apps) {
    if (!apps) return cb(null);
    var choices = appChoices(apps), byId = {};
    choices.forEach(function (c) { byId[c.id] = c; });
    var tiles = USUAL_APPS.filter(function (id) { return byId[id]; }).map(function (id) { return byId[id]; });
    cb((tiles.length ? tiles : choices).slice(0, 5));
  });
}

function uninstall(removeApp, cb) {
  applyKey('none', function () {
    // Out of the TV's inputs, before the app goes; eim is not asked when it was never put there.
    var input = (config || loadConfig()).tvInput ? applyInput : function (on, done) { done('off'); };
    input(false, function (state) {
      setInputStatus(state);
      try { fs.unlinkSync(HOOK); } catch (e) {}
      // Before DATA, which holds the LG's Home its entries fall back to.
      if (!setBinds(false)) log('uninstall: ' + KEYBINDS + ' cannot be read, left as it is');
      try { rmrf(DATA); } catch (e) { log('uninstall: ' + e.message); }
      try { rmrf(VIDEO); } catch (e) { log('uninstall: ' + e.message); }
      try { rmrf(OWN); } catch (e) {} // not the TV installer's files: not left to it to remove
      try { fs.unlinkSync(KEY_TEST); } catch (e) {}
      Object.keys(remoteReaders).forEach(stopRemote);
      log('uninstalled');
      if (!removeApp) return cb();
      luna('com.webos.appInstallService/dev/remove', { id: APP_ID }, function () { cb(); });
    });
  });
}

// The app removed from the TV's own menu leaves this running from memory: once
// its files have been gone for a minute (not an update, which puts them back
// within seconds), the key goes back to LG and everything else goes too.
var missing = 0;
function watchApp() {
  if (fs.existsSync(path.join(APP_DIR, 'appinfo.json'))) { missing = 0; return; }
  if (++missing < 3) return;
  log('the app is gone');
  uninstall(false, function () { process.exit(0); });
}

/* ---------- Home Assistant ---------- */

/*
 * Off until an address and a token are set in the settings: then up to four of its
 * entities beside the clock, and tiles (id "ha.<entity>") that switch a light, a switch
 * or an input_boolean, or run a scene or a script. This server makes every call, with
 * HA's REST API and short timeouts; the Home and the settings page only ask it. The
 * token is kept in a file of its own, never in the config, and never goes back to a page
 * or into the log. An https address goes through the TV's curl, as updates do: the token
 * then reaches curl on its standard input, not its command line, which other programs see.
 */
var parseUrl = require('url').parse;
var HA_TOKEN = path.join(DATA, 'ha-token');
var HA_TIMEOUT = 4000;
var HA_MAX = 8 * 1024 * 1024; // a whole /api/states, for the settings' lists
var HA_SHOW = 4;
var HA_ENTITY = /^[a-z0-9_]+\.[a-z0-9_]+$/;
var HA_URL = /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/;
// A long-lived access token is a JWT: nothing that could end a header or a line of curl's config.
var HA_TOKEN_RE = /^[A-Za-z0-9._~+\/=-]{20,2000}$/;
// What OK on a tile asks, by the entity's domain.
var HA_PRESS = { light: 'toggle', 'switch': 'toggle', input_boolean: 'toggle', scene: 'turn_on', script: 'turn_on' };
// The address, and the entities beside the clock: [{id, name}].
DEFAULTS.haUrl = null;
DEFAULTS.haShow = [];

function haTokenNow() {
  try { return fs.readFileSync(HA_TOKEN, 'utf8').trim(); } catch (e) { return ''; }
}

// The entity a tile switches, or null for any other tile.
function haTile(id) {
  var m = /^ha\.(([a-z0-9_]+)\.[a-z0-9_]+)$/.exec(id || '');
  return m && has(HA_PRESS, m[2]) ? m[1] : null;
}

// The entities the Home shows: those beside the clock, then the tiles'.
function haIds() {
  var ids = [];
  (config.haShow || []).forEach(function (e) { if (ids.indexOf(e.id) === -1) ids.push(e.id); });
  (config.tiles || []).forEach(function (t) { var e = haTile(t.id); if (e && ids.indexOf(e) === -1) ids.push(e); });
  return ids;
}

/*
 * These paths of HA's API, all at once, at base with token; cb([{code, body}]) in the same
 * order, code 0 where HA did not answer in time. With post, a POST of that JSON to each.
 */
function haAsk(base, token, paths, post, cb) {
  if (!paths.length) return cb([]);
  var none = function () { return paths.map(function () { return { code: 0, body: '' }; }); };
  if (/^https:/.test(base)) {
    if (!fs.existsSync(CURL)) return cb(none());
    // One curl for every path, each answer followed by its status on a line of its own:
    // HA's JSON and its error pages are one line each.
    var args = ['-sS', '-K', '-', '--connect-timeout', '3', '--max-time', String(HA_TIMEOUT / 1000), '-w', '\\n%{http_code}\\n'];
    if (post) args.push('-X', 'POST', '-H', 'Content-Type: application/json', '-d', JSON.stringify(post));
    var child = execFile(CURL, args.concat(paths.map(function (p) { return base + p; })),
      { timeout: HA_TIMEOUT * paths.length + 2000, maxBuffer: HA_MAX }, function (err, out) {
        var lines = String(out || '').split('\n');
        cb(paths.map(function (p, i) { return { code: +lines[2 * i + 1] || 0, body: lines[2 * i] || '' }; }));
      });
    child.stdin.on('error', function () {});
    child.stdin.end('header = "Authorization: Bearer ' + token + '"\n');
    return;
  }
  var out = [], left = paths.length;
  paths.forEach(function (p, i) {
    var u = parseUrl(base + p), parts = [], size = 0, done = false;
    var fin = function (code, body) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      out[i] = { code: code, body: body };
      if (!--left) cb(out);
    };
    var r = http.request({ hostname: u.hostname, port: u.port || 80, path: u.path, method: post ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }, function (res) {
      res.on('data', function (d) { size += d.length; if (size <= HA_MAX) parts.push(d); });
      res.on('end', function () { fin(size > HA_MAX ? 0 : res.statusCode, Buffer.concat(parts).toString('utf8')); });
    });
    var timer = setTimeout(function () { fin(0, ''); r.abort(); }, HA_TIMEOUT);
    r.on('error', function () { fin(0, ''); });
    r.end(post ? JSON.stringify(post) : undefined);
  });
}

// What a failed answer means, for the settings page and the log.
function haError(code) { return code === 401 || code === 403 ? 'token' : code === 0 ? 'no answer' : 'HA answered ' + code; }

// Logged when it changes only: the Home asks every few seconds.
var haLast = '';
function haNote(what) {
  if (what !== haLast) log('home assistant: ' + what);
  haLast = what;
}

// An entity as the Home shows it: state, unit and name, cleaned.
function haEntity(e) {
  var a = (e && e.attributes) || {};
  return { s: str(e && e.state, 60), u: str(a.unit_of_measurement, 12), n: str(a.friendly_name, 60) };
}

// cb({entity: {s, u, n}}) for the entities the Home shows; those HA did not give are missing.
// One ask at a time, which those coming meanwhile share: an HA that hangs keeps one waiting, not a pile.
var haWaiting = null;
function haStates(cb) {
  var ids = haIds(), token = haTokenNow();
  if (!config.haUrl || !token || !ids.length) return cb({});
  if (haWaiting) return haWaiting.push(cb);
  haWaiting = [cb];
  haAsk(config.haUrl, token, ids.map(function (id) { return '/api/states/' + id; }), null, function (res) {
    var states = {}, bad = 0;
    res.forEach(function (r, i) {
      var e = null;
      if (r.code === 200) { try { e = JSON.parse(r.body); } catch (x) {} }
      if (e && e.entity_id === ids[i]) states[ids[i]] = haEntity(e);
      else if (r.code !== 404) bad = r.code || -1;
    });
    haNote(bad ? haError(bad === -1 ? 0 : bad) : 'answering');
    var waiting = haWaiting;
    haWaiting = null;
    waiting.forEach(function (f) { f(states); });
  });
}

// The Home's two calls: the values, and OK on a tile. Only from the Home, as the open apps.
function haHome(req, res, m, p) {
  if (!fromHome(req)) {
    log('home assistant refused: ' + req.socket.remoteAddress + ', origin ' + req.headers.origin);
    return send(res, 403, { ok: false, error: 'the Home only' });
  }
  var cors = req.headers.origin ? { 'Access-Control-Allow-Origin': req.headers.origin, 'Vary': 'Origin' } : {};
  if (m === 'GET' && p === '/api/ha/states') return haStates(function (s) { send(res, 200, { ok: true, states: s }, cors); });
  if (m === 'OPTIONS' && p === '/api/ha/press') {
    cors['Access-Control-Allow-Methods'] = 'POST';
    cors['Access-Control-Allow-Headers'] = 'Content-Type';
    cors['Access-Control-Max-Age'] = '600';
    return send(res, 204, '', cors);
  }
  // JSON only: from a page elsewhere, that type needs a preflight, which fromHome refuses.
  if (m === 'POST' && p === '/api/ha/press') {
    if (String(req.headers['content-type'] || '').split(';')[0].toLowerCase() !== 'application/json') return send(res, 415, { ok: false, error: 'bad request' }, cors);
    return readBody(req, MAX_JSON, function (b) {
      var body = null;
      try { body = JSON.parse(String(b)); } catch (e) {}
      var id = body && typeof body.id === 'string' ? body.id : '';
      // Only an entity a tile has: never any other HA can switch.
      var tiled = (config.tiles || []).some(function (t) { return haTile(t.id) === id; });
      if (!tiled) return send(res, 400, { ok: false, error: 'not a tile' }, cors);
      var token = haTokenNow();
      if (!config.haUrl || !token) return send(res, 409, { ok: false, error: 'Home Assistant is off' }, cors);
      var domain = id.split('.')[0];
      haAsk(config.haUrl, token, ['/api/services/' + domain + '/' + HA_PRESS[domain]], { entity_id: id }, function (r) {
        var ok = r[0].code === 200;
        haNote(ok ? 'answering' : haError(r[0].code));
        if (ok) log('home assistant: ' + domain + '.' + HA_PRESS[domain] + ' ' + id);
        haStates(function (s) { send(res, ok ? 200 : 502, { ok: ok, states: s, error: ok ? undefined : haError(r[0].code) }, cors); });
      });
    });
  }
  return send(res, 405, { ok: false, error: 'not allowed' }, cors);
}

/*
 * The settings page's calls, behind the PIN. POST /api/ha:
 *   {url, token}  checked against HA, then kept; a new address needs the token again, so a
 *                 change of address can never send the kept token somewhere else
 *   {url: null}   off: the token, the entities and the tiles go
 *   {show: [{id, name}]}  the entities beside the clock, up to four
 * GET /api/ha/entities lists what HA has, to choose from: names only, and the values of those
 * the Home shows. Without a PIN anyone on the network can open this page, and HA's values (who
 * is home, a door) are not theirs to read through the TV.
 */
function haSettings(req, res, m, p) {
  if (m === 'GET' && p === '/api/ha/entities') {
    var token = haTokenNow();
    if (!config.haUrl || !token) return send(res, 409, { ok: false, error: 'Home Assistant is off' });
    return haAsk(config.haUrl, token, ['/api/states'], null, function (r) {
      var list = null;
      if (r[0].code === 200) { try { list = JSON.parse(r[0].body); } catch (e) {} }
      if (!Array.isArray(list)) return send(res, 502, { ok: false, error: haError(r[0].code === 200 ? 0 : r[0].code) });
      var ids = haIds(), states = {};
      list = list.filter(function (e) { return e && HA_ENTITY.test(e.entity_id || ''); });
      list.forEach(function (e) { if (ids.indexOf(e.entity_id) !== -1) states[e.entity_id] = haEntity(e); });
      send(res, 200, { ok: true, entities: list.map(function (e) { return { id: e.entity_id, n: haEntity(e).n }; }), states: states });
    });
  }
  if (m !== 'POST' || p !== '/api/ha') return send(res, 404, { ok: false, error: 'not found' });
  readJson(req, res, function (body) {
    if (has(body, 'show')) {
      var v = body.show, show = [];
      if (!Array.isArray(v) || v.length > HA_SHOW) return send(res, 400, { ok: false, error: 'invalid: show' });
      for (var i = 0; i < v.length; i++) {
        if (!v[i] || !HA_ENTITY.test(v[i].id || '')) return send(res, 400, { ok: false, error: 'invalid: show' });
        show.push({ id: v[i].id, name: str(v[i].name, 40) });
      }
      config.haShow = show;
      saveConfig();
      return send(res, 200, { ok: true, config: publicConfig() });
    }
    if (body.url === null) {
      try { fs.unlinkSync(HA_TOKEN); } catch (e) {}
      config.haUrl = null;
      config.haShow = [];
      if (config.tiles) config.tiles = config.tiles.filter(function (t) { return !/^ha\./.test(t.id); });
      saveConfig();
      log('home assistant: off');
      return send(res, 200, { ok: true, config: publicConfig() });
    }
    var url = typeof body.url === 'string' ? body.url.replace(/^\s+|\/*\s*$/g, '') : '';
    if (!HA_URL.test(url)) return send(res, 400, { ok: false, error: 'address' });
    var given = typeof body.token === 'string' && body.token.replace(/\s+/g, '');
    if (given && !HA_TOKEN_RE.test(given)) return send(res, 400, { ok: false, error: 'token' });
    if (!given && url !== config.haUrl) return send(res, 400, { ok: false, error: 'token needed' });
    var token = given || haTokenNow();
    if (!token) return send(res, 400, { ok: false, error: 'token needed' });
    haAsk(url, token, ['/api/'], null, function (r) {
      if (r[0].code !== 200) return send(res, 502, { ok: false, error: haError(r[0].code) });
      try {
        if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, 448);
        if (given) writeAtomic(HA_TOKEN, given + '\n');
        config.haUrl = url;
        saveConfig();
      } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
      log('home assistant: connected to ' + url);
      haLast = 'answering';
      send(res, 200, { ok: true, config: publicConfig() });
    });
  });
}

/* ---------- HTTP ---------- */

var TYPES = { '.html': 'text/html; charset=utf-8', '.woff2': 'font/woff2', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.js': 'text/javascript; charset=utf-8' };

function send(res, status, body, headers) {
  var h = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  Object.keys(headers || {}).forEach(function (k) { h[k] = headers[k]; });
  if (typeof body === 'object' && !Buffer.isBuffer(body)) {
    body = JSON.stringify(body);
    h['Content-Type'] = 'application/json';
  }
  res.writeHead(status, h);
  res.end(body);
}

function sendFile(res, file, cache, extra) {
  fs.readFile(file, function (err, data) {
    if (err) return send(res, 404, { ok: false, error: 'not found' });
    var h = { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' };
    if (cache) h['Cache-Control'] = cache;
    Object.keys(extra || {}).forEach(function (k) { h[k] = extra[k]; });
    send(res, 200, data, h);
  });
}

/*
 * The apps open on the TV that the Home offers to close: those a tile could open, which
 * LG's launcher shows (appChoices: not Lightkeeper, inputs, Live TV or apps kept hidden),
 * and never LG's Home. From applicationManager/running, which on a C1 with webOS 6.5.3
 * answers {running: [{id, appType, defaultWindowType, processid, webprocessid}]}, listing
 * LG's Home, inputs, overlays (voice, livemenu) and AirPlay too.
 */
var LG_HOME = 'com.webos.app.home';
function openApps(running, apps) {
  var on = {};
  ((running && running.running) || []).forEach(function (r) { if (r && typeof r.id === 'string') on[r.id] = true; });
  return appChoices(apps).filter(function (a) { return on[a.id] && a.id !== LG_HOME; });
}

function listOpen(cb) {
  listApps(function (apps) {
    luna('com.webos.applicationManager/running', {}, function (r) { cb(openApps(r, apps)); });
  });
}

// Closes these apps one after the other; cb(the ones closed).
function closeApps(ids, cb) {
  var closed = [];
  (function next(i) {
    if (i === ids.length) {
      if (closed.length) log('closed from the Home: ' + closed.join(', '));
      return cb(closed);
    }
    luna('com.webos.applicationManager/closeByAppId', { id: ids[i] }, function (r) {
      if (r) closed.push(ids[i]);
      next(i + 1);
    });
  })(0);
}

/*
 * Open apps are listed and closed for the Home only: from the TV itself, by a page of
 * its own. The Home is a file:// page, whose Origin is "null"; a page on the TV's own
 * servers has a loopback one. The PIN, which the Home does not have, is not asked.
 * ponytail: a sandboxed frame in the TV's browser also sends "null"; a token read by
 * the Home through the Homebrew Channel would close that.
 */
// webOS 6 sends the Home's own file:// origin with a POST, as the TV's log showed on a C1.
function fromHome(req) {
  var a = String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''), o = req.headers.origin;
  return (a === '127.0.0.1' || a === '::1') &&
    (o === undefined || o === 'null' || o === 'file://' || o === 'file://' + APP_ID || o === 'file://' + APP_ID + '-webos' ||
      /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o));
}

// The TV itself and the private ranges: nothing from beyond the local network.
function isLocal(addr) {
  addr = String(addr || '').replace(/^::ffff:/, '');
  if (net.isIPv4(addr)) {
    var p = addr.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || (p[0] === 192 && p[1] === 168) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 169 && p[1] === 254);
  }
  return addr === '::1' || /^f[cd]/i.test(addr) || /^fe[89ab]/i.test(addr);
}

// An IP literal or localhost only: a name rebound to the TV's address is refused.
function hostOk(req) {
  var h = String(req.headers.host || '').toLowerCase();
  var m = /^\[([^\]]+)\](:\d+)?$/.exec(h);
  if (m) h = m[1];
  else h = h.replace(/:\d+$/, '');
  return !!net.isIP(h) || h === 'localhost';
}

// A write needs this exact type, which a page elsewhere cannot send without a
// preflight that is never approved, and an Origin, when sent, of this host.
function postOk(req, type) {
  if (String(req.headers['content-type'] || '').split(';')[0].toLowerCase() !== type) return false;
  var origin = req.headers.origin;
  return !origin || origin.replace(/^https?:\/\//, '') === req.headers.host;
}

function readBody(req, limit, cb) {
  var chunks = [], size = 0, over = false;
  req.on('data', function (d) {
    size += d.length;
    if (size > limit) { over = true; chunks = []; return; }
    if (!over) chunks.push(d);
  });
  req.on('end', function () { cb(over ? null : Buffer.concat(chunks)); });
}

function readJson(req, res, cb) {
  if (!postOk(req, 'application/json')) return send(res, 415, { ok: false, error: 'bad request' });
  readBody(req, MAX_JSON, function (b) {
    if (!b) return send(res, 413, { ok: false, error: 'too large' });
    var j = null;
    try { j = JSON.parse(b.toString('utf8')); } catch (e) {}
    if (!j || typeof j !== 'object') return send(res, 400, { ok: false, error: 'malformed JSON' });
    cb(j);
  });
}

// The size of a JPEG, from its first frame header, or null if it is not one.
function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return null;
  var i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xFF) return null;
    var m = b[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

/*
 * The size of a PNG with an alpha channel, grey or colour, from its header, or null
 * if it is not one: the signature, IHDR first, IEND last.
 * ponytail: the pixels are not decoded; the browser that shows it refuses a broken one.
 */
var PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
function pngSize(b) {
  if (!b || b.length < 8 + 25 + 12) return null;
  for (var i = 0; i < 8; i++) if (b[i] !== PNG_SIG[i]) return null;
  if (b.readUInt32BE(8) !== 13 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
  if (b.toString('ascii', b.length - 8, b.length - 4) !== 'IEND') return null;
  if (b[25] !== 4 && b[25] !== 6) return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

var keyStatus = 'off';

/*
 * The key asks the TV again while it waits. The status is put as set at each
 * start, but a GlassHouse installed after Lightkeeper, or one that has only
 * now put its filter in the chain, leaves the old word here: the settings page
 * would keep saying pending or no GlassHouse over a key that works, until the
 * server restarted. Reading the settings (which the page does every few
 * seconds) asks again, at most once a minute; the read answers with what is
 * known then and the next one carries the new word. applyKey writes nothing
 * new when all is as set, and nothing at all where GlassHouse is still absent.
 */
var KEY_RECHECK_MS = recheckEvery(process.env.LIGHTKEEPER_KEY_RECHECK);
var KEY_PENDING_MAX_MS = 3600000;
var keyRecheckedAt = 0, keyPendingSince = 0;

// Milliseconds, or the minute when the value is not a number: NaN would let every read ask the TV.
function recheckEvery(v) { return /^\d+$/.test(String(v)) ? +v : 60000; }

/*
 * Whether a read asks again: while the key waits (pending, no GlassHouse) or
 * failed, at most once every `every` ms. After an hour of pending in a row it
 * stops asking, until the key is changed in the settings or the server
 * restarts: a filter that has not reached the chain in an hour will not by
 * itself, and each ask may rewrite the key map and restart GlassHouse.
 */
function recheckDue(status, key, now, at, pendingSince, every) {
  if (key === 'none') return false;
  if (status !== 'pending' && status !== 'noglasshouse' && status !== 'failed') return false;
  if (status === 'pending' && pendingSince && now - pendingSince >= KEY_PENDING_MAX_MS) return false;
  return now - at >= every;
}

// The hour of pending counts from the first pending in a row, or from a change of the key.
function setKeyStatus(state, keyChanged) {
  if (state !== 'pending') keyPendingSince = 0;
  else if (keyChanged || keyStatus !== 'pending') keyPendingSince = Date.now();
  keyStatus = state;
}

function recheckKey() {
  var now = Date.now();
  if (!recheckDue(keyStatus, config.key, now, keyRecheckedAt, keyPendingSince, KEY_RECHECK_MS)) return;
  keyRecheckedAt = now;
  applyKey(config.key, function (state) {
    if (state !== keyStatus) { setKeyStatus(state); log('key: ' + state); }
  });
}

function handle(req, res) {
  if (!isLocal(req.socket.remoteAddress)) return send(res, 403, { ok: false, error: 'local network only' });
  if (!hostOk(req)) return send(res, 403, { ok: false, error: 'use the TV\'s address' });
  var u = String(req.url || '/'), q = u.indexOf('?');
  var p = q === -1 ? u : u.slice(0, q), query = q === -1 ? '' : u.slice(q + 1);
  var m = req.method;

  if (m === 'GET' && (p === '/' || p === '/settings')) {
    return sendFile(res, path.join(HERE, 'settings.html'), 'no-store', {
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob:; connect-src 'self' https://geocoding-api.open-meteo.com https://api.open-meteo.com; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY'
    });
  }
  if (m === 'GET' && p === '/logos.js') return sendFile(res, path.join(APP_DIR, 'logos.js'), 'no-cache');
  if (m === 'GET' && /^\/logos\/[a-z0-9]+\.png$/.test(p)) return sendFile(res, path.join(APP_DIR, p.slice(1)), 'max-age=86400');
  if (m === 'GET' && /^\/jost(-[235]00)?\.woff2$/.test(p)) return sendFile(res, path.join(APP_DIR, p.slice(1)), 'max-age=86400');
  if (m === 'GET' && /^\/clock\/(classic|mono|rounded|digital)\.woff2$/.test(p)) return sendFile(res, path.join(APP_DIR, p.slice(1)), 'max-age=86400');
  if (m === 'GET' && /^\/backgrounds\/((thumbs\/)?[a-z0-9-]+\.jpg|index\.json)$/.test(p)) {
    // The list changes with an update of the app; the pictures under a name never do.
    return sendFile(res, path.join(APP_DIR, p.slice(1)), /\.json$/.test(p) ? 'no-cache' : 'max-age=86400');
  }
  // The background in use: the picture uploaded, or the one chosen among those the app carries.
  if (m === 'GET' && p === '/background.jpg') return sendFile(res, chosenFile(), 'max-age=31536000');
  // A picture uploaded, never changed under its id; its small copy, or itself when it has none.
  var mp = /^\/mine\/(my-[0-9a-f]{8})(-thumb)?\.jpg$/.exec(p);
  if (m === 'GET' && mp) {
    var thumb = mp[2] && fs.existsSync(minePath(mp[1], true));
    // Not kept by the browser when the small copy is still on its way.
    return sendFile(res, minePath(mp[1], thumb), mp[2] && !thumb ? 'no-store' : 'max-age=31536000');
  }
  // A logo uploaded, never changed under its id.
  var lp = /^\/mylogos\/(up-[0-9a-f]{8})\.png$/.exec(p);
  if (m === 'GET' && lp) return sendFile(res, logoPath(lp[1]), 'max-age=31536000', { 'Content-Security-Policy': "default-src 'none'" });
  if (m === 'GET' && p === '/icon') {
    var id = decodeURIComponent((/(?:^|&)id=([^&]*)/.exec(query) || [])[1] || '');
    if (!ID_RE.test(id)) return send(res, 400, { ok: false, error: 'bad id' });
    return listApps(function (apps) {
      var f = iconFile(apps, id);
      if (!f) return send(res, 404, { ok: false, error: 'no icon' });
      // As data for a page that turns it white: a canvas may always read a data: picture.
      if (/(?:^|&)data=1(?:&|$)/.test(query)) {
        return fs.readFile(f, function (err, data) {
          if (err) return send(res, 404, { ok: false, error: 'no icon' });
          send(res, 200, { ok: true, src: 'data:' + (TYPES[path.extname(f).toLowerCase()] || 'image/png') + ';base64,' + data.toString('base64') },
            { 'Access-Control-Allow-Origin': '*' });
        });
      }
      sendFile(res, f, 'max-age=86400', { 'Content-Security-Policy': "default-src 'none'" });
    });
  }
  // The Home reads this from its own file:// page, so any origin may read it;
  // it holds nothing secret.
  if (m === 'GET' && p === '/api/config') {
    // The apps asked again at most once a minute, and not waited for: Luna may be slow after power on.
    if (!appsAsked) { appsAsked = true; listApps(function () { appsAsked = false; }); }
    var c = publicConfig(true);
    recheckKey();
    c.keyStatus = keyWord();
    return send(res, 200, c, { 'Access-Control-Allow-Origin': '*' });
  }

  if (p === '/api/open' || p === '/api/close') {
    if (!fromHome(req)) {
      log('open apps refused: ' + req.socket.remoteAddress + ', origin ' + req.headers.origin);
      return send(res, 403, { ok: false, error: 'the Home only' });
    }
    var cors = req.headers.origin ? { 'Access-Control-Allow-Origin': req.headers.origin, 'Vary': 'Origin' } : {};
    if (m === 'GET' && p === '/api/open' && !config.openApps) return send(res, 200, { ok: true, apps: [] }, cors);
    if (m === 'GET' && p === '/api/open') return listOpen(function (open) { send(res, 200, { ok: true, apps: open }, cors); });
    if (m === 'OPTIONS' && p === '/api/close') {
      cors['Access-Control-Allow-Methods'] = 'POST';
      cors['Access-Control-Allow-Headers'] = 'Content-Type';
      cors['Access-Control-Max-Age'] = '600';
      return send(res, 204, '', cors);
    }
    // JSON only: from a page elsewhere, that type needs a preflight, which fromHome refuses.
    if (m === 'POST' && p === '/api/close') {
      if (!config.openApps) return send(res, 409, { ok: false, error: 'the open apps button is off' }, cors);
      if (String(req.headers['content-type'] || '').split(';')[0].toLowerCase() !== 'application/json') return send(res, 415, { ok: false, error: 'bad request' }, cors);
      return readBody(req, MAX_JSON, function (b) {
        var body = null;
        try { body = JSON.parse(String(b)); } catch (e) {}
        if (!body || !(body.all === true || (typeof body.id === 'string' && ID_RE.test(body.id)))) return send(res, 400, { ok: false, error: 'id or all expected' }, cors);
        // Only what the Home would list: never Lightkeeper, an input or LG's Home.
        listOpen(function (open) {
          var ids = open.map(function (a) { return a.id; }).filter(function (id) { return body.all || id === body.id; });
          closeApps(ids, function (closed) {
            send(res, 200, { ok: true, closed: closed, apps: open.filter(function (a) { return closed.indexOf(a.id) === -1; }) }, cors);
          });
        });
      });
    }
    return send(res, 405, { ok: false, error: 'not allowed' }, cors);
  }
  // Home Assistant: the Home's values and presses (haHome), then the settings' (haSettings).
  if (p === '/api/ha/states' || p === '/api/ha/press') return haHome(req, res, m, p);
  if (p.indexOf('/api/') !== 0) return send(res, 404, { ok: false, error: 'not found' });
  if (!pinOk(req)) {
    return send(res, 401, { ok: false, error: Date.now() < pinLockedUntil ? 'locked' : 'pin' });
  }
  if (p === '/api/ha' || p === '/api/ha/entities') return haSettings(req, res, m, p);

  if (m === 'GET' && p === '/api/tv') {
    return listApps(function (apps) {
      inputChoices(apps, function (inputs) {
        send(res, 200, {
          ok: true, apps: tileChoices(apps), inputs: inputs, keyStatus: keyWord(),
          keys: keysOnTv().map(function (k) { return { key: k.key, title: k.title }; }),
          glasshouse: fs.existsSync(path.join(TVWEB, 'tvweb.js'))
        });
      });
    });
  }
  if (m === 'POST' && p === '/api/config') {
    return readJson(req, res, function (body) {
      var change = validate(body, keyNames());
      if (typeof change === 'string') return send(res, 400, { ok: false, error: 'invalid: ' + change });
      // The clock in the city's time needs a weather city: refused without one, and off when the city goes.
      if (has(change, 'weather') && change.weather === null) change.cityTime = false;
      if (change.cityTime === true && !(has(change, 'weather') ? change.weather : config.weather)) {
        return send(res, 400, { ok: false, error: 'the clock in the city\'s time needs a city for the weather' });
      }
      movePort(change.port, function (err) {
        if (err) return send(res, 409, { ok: false, error: err });
        // Lightkeeper among the inputs: the TV is asked first, and the switch saved as the TV left it.
        var input = has(change, 'tvInput') && change.tvInput !== config.tvInput ? applyInput : function (on, done) { done(); };
        input(change.tvInput, function (state) {
          if (state) change.tvInput = setInputStatus(state);
          // A picture uploaded is chosen as such; one the app carries leaves the pictures in the list.
          var mine = has(change, 'preset') && MINE_ID.test(change.preset) ? change.preset : null;
          if (mine) delete change.preset;
          Object.keys(change).forEach(function (k) { config[k] = change[k]; });
          if (mine) config.background = { custom: true, id: mine, rev: (config.background.rev || 0) + 1 };
          else if (has(change, 'preset') && config.background.custom) config.background = { custom: false, rev: (config.background.rev || 0) + 1 };
          try { saveConfig(); } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
          syncOwn();
          if (has(change, 'homeOnly') || has(change, 'keepInMemory')) remoteTick();
          if (!has(change, 'key')) return send(res, 200, { ok: true, config: publicConfig(), keyStatus: keyWord() });
          applyKey(config.key, function (state2) {
            setKeyStatus(state2, true);
            remoteTick();
            send(res, 200, { ok: true, config: publicConfig(), keyStatus: keyWord() });
          });
        });
      });
    });
  }
  // The pictures uploaded: how many bytes each, and the room left where they are kept.
  if (m === 'GET' && p === '/api/backgrounds') {
    return freeSpace(function (free) { send(res, 200, { ok: true, mine: mineSizes(), free: free, keepFree: MIN_FREE }); });
  }
  // One more picture, chosen at once; refused when it would leave less than MIN_FREE free.
  if (m === 'POST' && p === '/api/background') {
    if (!postOk(req, 'image/jpeg')) return send(res, 415, { ok: false, error: 'a JPEG is expected' });
    return readBody(req, MAX_IMAGE, function (b) {
      if (!b) return send(res, 413, { ok: false, error: 'too large' });
      var size = jpegSize(b);
      if (!size || size.width < 640 || size.width > 3840 || size.height > 2160) {
        return send(res, 400, { ok: false, error: 'a JPEG up to 3840 × 2160 is expected' });
      }
      freeSpace(function (free) {
        if (free === null || free - b.length < MIN_FREE) {
          log('picture refused: ' + (free === null ? 'free space unknown' : free + ' bytes free'));
          return send(res, 507, { ok: false, error: 'space', free: free, keepFree: MIN_FREE });
        }
        var id = newMineId();
        try {
          if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, 448);
          if (!fs.existsSync(MINE)) fs.mkdirSync(MINE, 448);
          writeAtomic(minePath(id), b, 420);
          config.mine = mineIds().concat([id]);
          config.background = { custom: true, id: id, rev: (config.background.rev || 0) + 1 };
          saveConfig();
        } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
        syncOwn();
        send(res, 200, { ok: true, id: id, config: publicConfig() });
      });
    });
  }
  // Its small copy, made by the page that sent it.
  var tid = (/(?:^|&)id=(my-[0-9a-f]{8})(?:&|$)/.exec(query) || [])[1];
  if (m === 'POST' && p === '/api/background/thumb') {
    if (!postOk(req, 'image/jpeg')) return send(res, 415, { ok: false, error: 'a JPEG is expected' });
    if (!tid || mineIds().indexOf(tid) === -1) return send(res, 404, { ok: false, error: 'no such picture' });
    return readBody(req, MAX_THUMB, function (b) {
      var size = b && jpegSize(b);
      if (!size || size.width > 640) return send(res, 400, { ok: false, error: 'a JPEG up to 640 wide is expected' });
      try { writeAtomic(minePath(tid, true), b, 420); } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
      send(res, 200, { ok: true });
    });
  }
  // A picture taken away, with its small copy: the chosen one without an id, as up to 1.0.7.
  if (m === 'DELETE' && p === '/api/background') {
    var gone = tid || (config.background.custom ? config.background.id : null);
    if (gone) {
      [false, true].forEach(function (t) { try { fs.unlinkSync(minePath(gone, t)); } catch (e) {} });
      config.mine = mineIds();
      if (config.backgroundPool) config.backgroundPool = config.backgroundPool.filter(function (b) { return b !== gone; });
    }
    if (config.background.custom && (!gone || config.background.id === gone)) config.background = { custom: false, rev: (config.background.rev || 0) + 1 };
    saveConfig();
    syncOwn();
    return send(res, 200, { ok: true, config: publicConfig() });
  }
  // The room for a video, asked before it is sent; the video, in place of the last one; and taken away.
  if (m === 'GET' && p === '/api/video') {
    return freeSpace(function (free) { send(res, 200, { ok: true, free: free, keepFree: MIN_FREE }); }, VIDEO);
  }
  if (m === 'POST' && p === '/api/video') {
    if (!postOk(req, 'video/mp4')) return send(res, 415, { ok: false, error: 'an MP4 or MOV video is expected' });
    return receiveVideo(req, res);
  }
  if (m === 'DELETE' && p === '/api/video') {
    config.video = null;
    config.videoBackground = false;
    saveConfig();
    cleanVideo();
    return send(res, 200, { ok: true, config: publicConfig() });
  }
  // A logo of yours for tiles, chosen by the page for one; refused when it would leave less than MIN_FREE free.
  if (m === 'POST' && p === '/api/logo') {
    if (!postOk(req, 'image/png')) return send(res, 415, { ok: false, error: 'a PNG is expected' });
    return readBody(req, MAX_LOGO, function (b) {
      if (!b) return send(res, 413, { ok: false, error: 'too large' });
      var size = pngSize(b);
      if (!size || !size.width || !size.height || size.width > 2000 || size.height > 240) {
        return send(res, 400, { ok: false, error: 'a PNG with transparency up to 2000 × 240 is expected' });
      }
      if (Object.keys(myLogos()).length >= MAX_LOGOS) return send(res, 409, { ok: false, error: 'logos', max: MAX_LOGOS });
      freeSpace(function (free) {
        if (free === null || free - b.length < MIN_FREE) return send(res, 507, { ok: false, error: 'space', free: free, keepFree: MIN_FREE });
        var id = newLogoId();
        try {
          if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, 448);
          if (!fs.existsSync(MY_LOGOS)) fs.mkdirSync(MY_LOGOS, 448);
          writeAtomic(logoPath(id), b, 420);
          config.myLogos = myLogos();
          config.myLogos[id] = [size.width, size.height];
          saveConfig();
        } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
        send(res, 200, { ok: true, id: id, config: publicConfig() });
      });
    });
  }
  // A logo taken away: the tiles that showed it go back to their own.
  var lid = (/(?:^|&)id=(up-[0-9a-f]{8})(?:&|$)/.exec(query) || [])[1];
  if (m === 'DELETE' && p === '/api/logo') {
    if (!lid) return send(res, 400, { ok: false, error: 'bad id' });
    try { fs.unlinkSync(logoPath(lid)); } catch (e) {}
    config.myLogos = myLogos();
    (config.tiles || []).forEach(function (t) { if (t.logo === lid) delete t.logo; });
    saveConfig();
    return send(res, 200, { ok: true, config: publicConfig() });
  }
  if (m === 'POST' && p === '/api/screensaver') {
    return readJson(req, res, function (body) {
      if (typeof body.pause !== 'boolean') return send(res, 400, { ok: false, error: 'pause expected' });
      pauseSaver(body.pause ? 3600000 : 0);
      send(res, 200, { ok: true, config: publicConfig() });
    });
  }
  if (m === 'POST' && p === '/api/pin') {
    return readJson(req, res, function (body) {
      var pin = body.pin;
      if (pin === '') config.pin = null;
      else if (typeof pin === 'string' && /^\d{4,8}$/.test(pin)) {
        var salt = crypto.randomBytes(16).toString('hex');
        config.pin = { salt: salt, hash: pinHash(pin, salt) };
      } else return send(res, 400, { ok: false, error: 'a PIN is 4 to 8 digits' });
      saveConfig();
      send(res, 200, { ok: true, config: publicConfig() });
    });
  }
  if (m === 'GET' && p === '/api/update') {
    return checkUpdate(false, function () { send(res, 200, updateReply()); });
  }
  if (m === 'POST' && p === '/api/update') {
    return readJson(req, res, function () {
      startUpdate(function (err, version) {
        if (err) return send(res, 409, { ok: false, error: err });
        send(res, 200, { ok: true, installing: version });
      });
    });
  }
  if (m === 'POST' && p === '/api/uninstall') {
    return readJson(req, res, function (body) {
      if (body.confirm !== true) return send(res, 400, { ok: false, error: 'confirm expected' });
      send(res, 200, { ok: true });
      setTimeout(function () { uninstall(true, function () { process.exit(0); }); }, 500);
    });
  }
  send(res, 404, { ok: false, error: 'not found' });
}

/* ---------- the port ---------- */

var PORT = 0;       // in use
var portTaken = 0;  // the port in the config, while another program has it
var listening = null;

function serveSafely(req, res) {
  try { handle(req, res); } catch (e) {
    log('error: ' + (e && e.stack || e));
    try { send(res, 500, { ok: false, error: 'server error' }); } catch (e2) {}
  }
}

// cb(error, server, port) on the first free port from `port` to `last`.
function listen(port, last, cb) {
  var server = http.createServer(serveSafely);
  server.requestTimeout = 0; // from node 18 on a request has five minutes in all: too few for a large video
  var busy = function (e) {
    if (e.code !== 'EADDRINUSE' || port >= last) return cb(e);
    log('port ' + port + ' is in use by another program');
    listen(port + 1, last, cb);
  };
  server.once('error', busy);
  server.listen(port, '0.0.0.0', function () {
    server.removeListener('error', busy);
    server.on('error', function (e) { log('server: ' + e.message); });
    cb(null, server, port);
  });
}

function serving(server, port) {
  listening = server;
  PORT = port;
  portTaken = port === config.port ? 0 : config.port;
  try { fs.writeFileSync(PORT_FILE, port + '\n'); } catch (e) { log('port file: ' + e.message); }
}

// A port chosen in the settings: open before it is saved, and the old one kept
// a minute for the Home and the page to move over. cb(error text) or cb().
var leaving = null; // that old one: { server, port, timer }
function movePort(port, cb) {
  if (port === undefined) return cb();
  if (port === PORT) { portTaken = 0; return cb(); }
  var moved = function (server) {
    var old = listening, was = PORT, going = { server: old, port: was };
    serving(server, port);
    portTaken = 0;
    going.timer = setTimeout(function () { old.close(); if (leaving === going) leaving = null; }, 60000);
    leaving = going;
    log('now on port ' + port + '; port ' + was + ' closes in a minute');
    cb();
  };
  // Back to the port just left: it is still this server's.
  if (leaving && leaving.port === port) { clearTimeout(leaving.timer); return moved(leaving.server); }
  listen(port, port, function (e, server) {
    if (e) return cb(e.code === 'EADDRINUSE' ? 'port ' + port + ' is in use by another program' : e.message);
    moved(server);
  });
}

function start() {
  config = loadConfig();
  if (config.tvInput) inputStatus = 'active';
  try { migrate(); } catch (e) { log('background.jpg: ' + e.message); }
  syncOwn();
  cleanVideo();
  // While another program has the port, the next free one of the ten after it.
  listen(config.port, Math.min(config.port + 10, 65535), function (e, server, port) {
    if (e) {
      log('server: ' + e.message + (e.code === 'EADDRINUSE' ? ': ports ' + config.port + ' to ' + Math.min(config.port + 10, 65535) +
        ' are all in use. Choose another one with: sh ' + HERE + '/setup.sh --port <port>' : ''));
      process.exit(1);
    }
    serving(server, port);
    log('Lightkeeper ' + VERSION + ' on port ' + port + (portTaken ? ', as another program has port ' + portTaken +
      '. Choose a port in the settings, or with: sh ' + HERE + '/setup.sh --port <port>' : ''));
  });

  // The key is put back as set at each start: GlassHouse may have been
  // reinstalled, or configd reset. Luna can be slow to come up after a boot.
  (function firstRun(tries) {
    var go = function () {
      applyKey(config.key, function (state) {
        setKeyStatus(state);
        if (state === 'failed' && tries < 10) setTimeout(function () { firstRun(tries + 1); }, 15000);
      });
    };
    if (config.tiles) return go();
    if (tries > 40) return;
    pickTiles(function (tiles) {
      if (!tiles) return setTimeout(function () { firstRun(tries + 1); }, 15000);
      config.tiles = tiles;
      try { saveConfig(); } catch (e) { log('config: ' + e.message); }
      go();
    });
  })(0);
  checkInput(0);
  setInterval(watchApp, 30000);
  remoteTick();
  setInterval(remoteTick, REMOTE_EVERY);
  // Stopped by the boot hook (an update, a new start): the screen saver watch and the remote's readers go too.
  process.on('SIGTERM', function () { process.exit(0); });
  process.on('exit', function () { if (saverChild) saverChild.kill(); Object.keys(remoteReaders).forEach(stopRemote); });
}

module.exports = { DEVICES: DEVICES, DEFAULTS: DEFAULTS, CATALOG: CATALOG, webUrl: webUrl, newer: newer, readManifest: readManifest, verifyIpk: verifyIpk, validate: validate, jpegSize: jpegSize, pngSize: pngSize, isLocal: isLocal, hostOk: hostOk,
  applyKey: applyKey, iconFile: iconFile, appsGone: appsGone, pickBackground: pickBackground, bgDue: bgDue, appChoices: appChoices, tileChoices: tileChoices, openApps: openApps, fromHome: fromHome, keysOnTv: keysOnTv,
  pinHash: pinHash, same: same, recheckEvery: recheckEvery, recheckDue: recheckDue,
  homeDevices: homeDevices, keyPresses: keyPresses, eventSize: eventSize, remoteWanted: remoteWanted };

if (require.main === module) {
  if (process.argv[2] === '--uninstall') {
    uninstall(true, function () { process.exit(0); });
  } else if (process.argv[2] === '--port') {
    config = loadConfig();
    var change = validate({ port: +process.argv[3] }, []);
    if (typeof change === 'string') { console.error('A port is a number from 1024 to 65535.'); process.exit(2); }
    config.port = change.port;
    saveConfig();
    console.error('Lightkeeper takes port ' + config.port + ' from its next start.');
  } else {
    start();
  }
}
