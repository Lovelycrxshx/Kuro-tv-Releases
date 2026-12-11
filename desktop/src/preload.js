'use strict';

/**
 * Exposes the same `window.KuroNative` object the Android WebView injects, so the
 * unchanged Kuro web bundle runs in Electron.
 *
 *  - synchronous calls (numbers, JSON strings, booleans) use `sendSync`
 *  - network calls reply later through `window.__nativeResult(id, error)`, exactly
 *    like MainActivity's `reply()`
 *  - side-effecting calls are fire-and-forget
 */

const { contextBridge, ipcRenderer } = require('electron');

const sync = (method, args) => ipcRenderer.sendSync('kuro:sync', method, args);
const call = (method, args) => ipcRenderer.send('kuro:call', method, args);
const fire = (method, args) => ipcRenderer.send('kuro:action', method, args);

/*
 * First run: the web bundle's own default is the phone layout. Desktop seeds its
 * site view before the settings module boots, so the widescreen left-rail shell is
 * the default — and a later choice in Settings is respected because it lands in
 * the same localStorage record.
 */
try {
  const SETTINGS_KEY = 'kuro-settings560-v1';
  if (!localStorage.getItem(SETTINGS_KEY)) {
    const boot = JSON.parse(sync('initialSettings', []) || '{}');
    if (boot.siteView === 'desktop' || boot.siteView === 'mobile') {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ siteView: boot.siteView }));
    }
  }
} catch (_) {}

const dims = () => ({
  width: window.innerWidth,
  height: window.innerHeight,
  physicalWidth: Math.round(window.innerWidth * (window.devicePixelRatio || 1)),
  physicalHeight: Math.round(window.innerHeight * (window.devicePixelRatio || 1)),
  dpr: window.devicePixelRatio || 1,
});

const KuroNative = {
  /* theme + window chrome */
  themeAccent111: (id) => fire('themeAccent111', [id]),
  themeAmoled152: (on) => fire('themeAmoled152', [on]),

  /* library network (answered through __nativeResult) */
  get: (id, url) => call('get', [id, url]),
  catalog573: (id, action, payload) => call('catalog573', [id, action, payload]),
  news: (id, mode) => call('news', [id, mode]),
  newsMetadata: (id, names) => call('newsMetadata', [id, names]),
  adultMetadata: (id, ids) => call('adultMetadata', [id, ids]),

  /* playback progress + checkpoints */
  progress15: (source, showIdentity, episode) => sync('progress15', [source, showIdentity, episode]),
  checkpointsExport152: () => sync('checkpointsExport152', []),
  checkpointsMerge152: (raw) => sync('checkpointsMerge152', [raw]),

  /* display / auto-next */
  displayInfo155: () => sync('displayInfo155', [dims()]),
  saveDisplay155: (dpi, uiScale, autoNextSec, upNextScale, recreateNow) =>
    sync('saveDisplay155', [dpi, uiScale, autoNextSec, upNextScale, recreateNow]),
  setAutoNextEnabled155: (on) => fire('setAutoNextEnabled155', [on]),
  previewAutoNext155: () => fire('previewAutoNext155', []),
  openDisplayDialog155: () => fire('openDisplayDialog155', []),

  /* network / performance */
  perfGet154: () => sync('perfGet154', []),
  perfSet154: (raw) => sync('perfSet154', [raw]),
  clearTempCache154: () => sync('clearTempCache154', []),
  forgetDeadHosts610: () => fire('forgetDeadHosts610', []),
  siteView154: () => sync('siteView154', []),

  /* settings + diagnostics */
  applySettings560: (raw) => fire('applySettings560', [raw]),
  settingsAction560: (action) => fire('settingsAction560', [action]),
  diagnostics560: () => sync('diagnostics560', []),
  updateButton15: () => fire('updateButton15', []),

  /* news */
  newsSettings: () => sync('newsSettings', []),
  setNewsAlerts: (enabled) => fire('setNewsAlerts', [enabled]),
  openNewsUrl: (url) => fire('openNewsUrl', [url]),

  /* local backup + profile images */
  backupFile560: (action, payload) => fire('backupFile560', [action, payload]),
  pickProfileImage155: (kind) => fire('pickProfileImage155', [kind]),
  profileArt581: (id) => fire('profileArt581', [id]),
  profileHeader560: (signedIn, avatar) => fire('profileHeader560', [signedIn, avatar]),

  /* browsers / external libraries */
  openAccountHelp: (kind) => fire('openAccountHelp', [kind]),
  copyAccountRedirect: (kind) => fire('copyAccountRedirect', [kind]),
  openExternalSource: (code) => fire('openExternalSource', [code]),
  openAnirakuTitle: (id) => fire('openAnirakuTitle', [id]),
  openLibrary11Episode: (id, episode) => fire('openLibrary11Episode', [id, episode]),
  openLibrary12Episode: (id, episode) => fire('openLibrary12Episode', [id, episode]),
  verifyLibrary11: () => fire('verifyLibrary11', []),

  /* player hand-off */
  play: (payload) => fire('play', [payload]),
  addServers: (session, payload) => fire('addServers', [session, payload]),

  /* entry splash + host health (Android-only visuals, accepted and ignored) */
  dismissEntry15: () => fire('dismissEntry15', []),
  openDisplayDialog155: () => fire('openDisplayDialog155', []),
  forgetDeadHosts610: () => fire('forgetDeadHosts610', []),

  /* watch-page overlays that only exist on Android: accepted and ignored */
  watchMenuNavigate560: (action, token) => fire('watchMenuNavigate560', [action, token]),
  watchSearchClosed: (token) => fire('watchSearchClosed', [token]),
  watchSearchSelected: (payload, token) => fire('watchSearchSelected', [payload, token]),
  watchAccountClosed: (token) => fire('watchAccountClosed', [token]),
  watchNewsClosed: (token) => fire('watchNewsClosed', [token]),

  /*
   * Accounts (AniList / MAL / Discord) — no OAuth redirect handler on desktop, so
   * these keep the same contract and answer with the bundle's own copy. The page
   * feature-detects every call, so a missing method would break a screen that
   * MainActivity always answers.
   */
  account: (id, action, payload) => call('account', [id, action, payload]),
  discordRpcEnabled563: () => false,
  setDiscordRpcEnabled563: (on) => fire('setDiscordRpcEnabled563', [on]),
  discordRpcStatus563: () => 'Discord Rich Presence needs the Android build’s Discord SDK.',
  discordOptions564: () => '{}',
  discordHistory564: () => 'No connection events yet.',
  discordLinkStatus154: () =>
    JSON.stringify({ linked: false, enabled: false, appInstalled: false, status: '' }),
  discordAction564: (action) => fire('discordAction564', [action]),

  /* voice search needs an Android speech recogniser */
  hasVoiceSearch154: () => false,
  voiceSearch154: () => fire('voiceSearch154', []),
};

const KuroDesktop = {
  shell: 'electron',
  version: sync('appVersion', []),
  platform: process.platform,
  /** Opens a URL in the user's browser (https only). */
  openExternal: (url) => fire('openExternal', [url]),
  /** Lets the page ask for the player window to be focused again. */
  focusPlayer: () => fire('focusPlayer', []),
};

contextBridge.exposeInMainWorld('KuroNative', KuroNative);
contextBridge.exposeInMainWorld('KuroDesktop', KuroDesktop);
