importScripts('platform.js', 'policy.js', 'native.js', 'credentials.js');
// Ordinary settings remain inaccessible to website content scripts.
void chrome.storage.local.setAccessLevel?.({accessLevel: 'TRUSTED_CONTEXTS'});
const TTL = 120_000;
const COOLDOWN = 600_000;
let queue = Promise.resolve();
const serial = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
const fresh = (site = 'learn', manual = false) => ({site, manual, status: 'running', expires: Date.now() + TTL, steps: {}});
const key = id => `tab:${id}`;
async function badge(tabId, text, title) {
  await chrome.action.setBadgeText({tabId, text});
  await chrome.action.setTitle({tabId, title});
}
async function releaseSubmission(tabId) {
  const active = await chrome.storage.session.get('submitting');
  if (active.submitting?.tabId === tabId) await chrome.storage.session.remove('submitting');
}
async function openSiteFromSettings(message, sender) {
  if (!THUCredentials.isSettings(chrome, sender)) return {ok: false, error: 'denied'};
  if (Object.keys(message).length !== 2 || typeof message.site !== 'string' || !Object.hasOwn(THU.SITES, message.site)) return {ok: false, error: 'invalid-request'};
  const site = message.site;
  const settings = await chrome.storage.local.get({username: '', mailUsername: ''});
  if (!THU.credentialFor(site, settings).username) return {ok: false, error: 'not-found'};
  let tabId;
  try {
    // Register this explicit attempt before loading a school page. A very fast
    // redirect must not see the previous automatic cooldown and retire its script.
    const tab = await chrome.tabs.create({url: 'about:blank', active: false});
    if (!Number.isInteger(tab?.id) || tab.id < 0) throw new Error('Missing tab');
    tabId = tab.id;
    await chrome.storage.session.set({[key(tabId)]: fresh(site, true)});
    await badge(tabId, '', `正在重新进入${THU.SITES[site].name}`);
    await chrome.tabs.update(tabId, {url: THU.SITES[site].home, active: true});
    return {ok: true};
  } catch {
    if (tabId !== undefined) {
      try { await chrome.storage.session.remove(key(tabId)); } catch { /* no credentials in this state */ }
      try { await chrome.tabs.remove(tabId); } catch { /* already closed */ }
    }
    return {ok: false, error: 'open-failed'};
  }
}
async function handle(message, sender) {
  if (!message || typeof message.op !== 'string') return null;
  if (message.op === 'open-site') return openSiteFromSettings(message, sender);
  if (message.op.startsWith('vault-')) return THUCredentials.manage(chrome, message, sender);
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab || THU.kind(sender.url) === 'other') return null;
  if (message.op === 'open-settings') { await chrome.runtime.openOptionsPage(); return true; }
  const tabId = sender.tab.id, storageKey = key(tabId);
  // Match the settings page after recovering existing Keychain accounts on a fresh install.
  const settings = await chrome.storage.local.get({username: '', mailUsername: '', automatic: true, siteAutomatic: {}, paused: false, pausedSites: {}, retryAfter: 0});
  const stored = await chrome.storage.session.get(storageKey);
  let state = stored[storageKey];
  const page = THU.kind(sender.url);
  const site = THU.siteFor(sender.url) || (['form', 'auth-result'].includes(page) && ['learn', 'info'].includes(message.site) ? message.site : null);
  // Identity forms must stay bound to the application that began this attempt.
  if (state && site && (state.site || 'learn') !== site) {
    if (['form', 'auth-result'].includes(page) && state.status === 'running') return null;
    state = null;
  }
  if (message.op === 'get-credential') {
    if (!state?.manual && !THU.automaticAllowed(state?.site, settings)) return {ok: false, error: 'denied'};
    const credential = THU.credentialFor(state?.site, settings);
    return THUCredentials.readForPage(chrome, sender, state, credential.username, credential.role);
  }
  if (message.op === 'ready-to-submit') {
    if (!state?.manual && !THU.automaticAllowed(state?.site, settings)) return false;
    return THUCredentials.readyForSubmit(chrome, sender, state, THU.credentialFor(state?.site, settings).username);
  }
  if (message.op === 'pause') {
    if (!site) return null;
    await chrome.storage.local.set({pausedSites: {...settings.pausedSites, [site]: true}});
    if (state) await chrome.storage.session.set({[storageKey]: {...state, status: 'paused'}});
    await releaseSubmission(tabId);
    await badge(tabId, '停', '已暂停自动登录；点击扩展按钮可重新启动');
    return null;
  }
  if (message.op === 'begin') {
    if (!(state?.manual && state.status === 'running') && !THU.automaticAllowed(site, settings)) return null;
    if (!THU.credentialFor(site, settings).username) {
      await badge(tabId, '!', THUNative.errors['not-found']);
      return {status: 'unconfigured'};
    }
    if (!state || state.status === 'done' || (['blocked', 'timeout', 'left-sso'].includes(state.status) && state.expires <= Date.now() && settings.retryAfter <= Date.now())) {
      const eligible = !!site && (['learn', 'entry', 'info', 'webvpn', 'mail-login', 'mail-app'].includes(page) || page === 'form');
      if (!eligible || !settings.automatic || settings.pausedSites[site] || (site === 'learn' && settings.paused) || settings.retryAfter > Date.now()) return null;
      state = fresh(site);
      await chrome.storage.session.set({[storageKey]: state});
    }
    if (state.status === 'running' && state.expires <= Date.now()) {
      state = {...state, status: 'timeout'};
      await chrome.storage.session.set({[storageKey]: state});
      await releaseSubmission(tabId);
      await badge(tabId, '!', '登录超时；点击扩展按钮可手动重试');
    }
    return {...state, expectedUsername: THU.credentialFor(state.site, settings).username};
  }
  if (message.op === 'claim') {
    if (!site || !state || (state.site || 'learn') !== site || !THU.actionAllowed(page, message.action)) return false;
    if (!state.manual && !THU.automaticAllowed(site, settings)) return false;
    if (['submit-webvpn', 'submit-academic'].includes(message.action) && site !== 'info') return false;
    const next = THU.claim(state, message.action, Date.now());
    if (!next) return false;
    // Commit before clicking. Survives navigation, service-worker sleep, and concurrent messages.
    if (['submit', 'submit-webvpn', 'submit-academic'].includes(message.action)) {
      const active = await chrome.storage.session.get('submitting');
      if (active.submitting && active.submitting.until > Date.now() && active.submitting.tabId !== tabId) return false;
      const retryAfter = Date.now() + COOLDOWN;
      const submitting = {tabId, until: Date.now() + TTL};
      if (message.action === 'submit-academic') submitting.academicRetryAfter = retryAfter;
      await chrome.storage.session.set({submitting});
      await chrome.storage.local.set({retryAfter});
    }
    await chrome.storage.session.set({[storageKey]: next});
    return true;
  }
  if (message.op === 'done' && state?.status === 'running' && ['learn', 'info', 'webvpn', 'mail-app'].includes(page) && (state.site || 'learn') === site) {
    await chrome.storage.session.set({[storageKey]: {...state, status: 'done'}});
    await releaseSubmission(tabId);
    await chrome.storage.local.set({retryAfter: 0});
    await badge(tabId, '✓', `已进入${THU.SITES[site].name}`);
    return true;
  }
  if (message.op === 'stop' && state?.status === 'running') {
    await chrome.storage.session.set({[storageKey]: {...state, status: 'blocked'}});
    await releaseSubmission(tabId);
    await chrome.storage.local.set({retryAfter: Date.now() + COOLDOWN});
    await badge(tabId, '!', '自动登录已停止；请查看网页上的提示');
  }
  return null;
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  serial(() => handle(message, sender)).then(reply).catch(() => reply(null));
  return true;
});
async function handleToolbarClick(tab) {
  if (!Number.isInteger(tab?.id) || tab.id < 0) return;
  let tabURL = tab.url;
  if (!tabURL) {
    try { tabURL = (await chrome.tabs.get(tab.id)).url; } catch { /* A closing tab has no restart target. */ }
  }
  // Clicking on our settings/preview pages is a no-op, including when the click event omits the URL.
  if (tabURL?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return;
  let context;
  try { context = await chrome.tabs.sendMessage(tab.id, {op: 'site-context'}, {frameId: 0}); } catch { /* Page may predate extension reload. */ }
  let site = (Object.hasOwn(THU.SITES, context?.site || '') && context.site) || THU.siteFor(tabURL);
  if (!site && ['form', 'auth-result', 'redirect'].includes(THU.kind(tabURL))) {
    const saved = (await chrome.storage.session.get(key(tab.id)))[key(tab.id)];
    if (Object.hasOwn(THU.SITES, saved?.site || '')) site = saved.site;
    else { await badge(tab.id, '', '认证页面仍在加载；请稍后再次点击'); return; }
  }
  if (!site) return;
  const target = THU.restartURL(tabURL, site, context?.applicationText);
  if (!target) return;
  const academic = THU.authApplication(context?.applicationText) === '综合教务系统';
  if (academic) {
    const previous = (await chrome.storage.session.get(key(tab.id)))[key(tab.id)];
    if (previous?.status === 'running' && previous.expires > Date.now() && previous.steps['submit-academic']) return;
  }
  const settings = await chrome.storage.local.get({username: '', mailUsername: '', pausedSites: {}});
  if (!THU.credentialFor(site, settings).username) return chrome.runtime.openOptionsPage();
  await chrome.storage.local.set({paused: false, pausedSites: {...settings.pausedSites, [site]: false}, retryAfter: 0});
  await chrome.storage.session.set({[key(tab.id)]: fresh(site, true)});
  await badge(tab.id, '', `正在重新进入${academic ? '综合教务系统' : THU.SITES[site].name}`);
  await chrome.tabs.update(tab.id, {url: target, active: true});
}
chrome.action.onClicked.addListener(tab => serial(() => handleToolbarClick(tab)).catch(() => {}));
// Course pages are outside our host permissions. End only this attempt when
// its tab leaves SSO. We cannot infer that the destination actually logged in.
async function leaveAcademicSSO(id) {
  const {submitting} = await chrome.storage.session.get('submitting');
  if (submitting?.tabId !== id || !submitting.academicRetryAfter) return;
  const state = (await chrome.storage.session.get(key(id)))[key(id)];
  if (state?.status !== 'running' || !state.steps['submit-academic']) return;
  await chrome.storage.session.set({[key(id)]: {...state, status: 'left-sso'}});
  await releaseSubmission(id);
  const {retryAfter} = await chrome.storage.local.get('retryAfter');
  if (retryAfter === submitting.academicRetryAfter) await chrome.storage.local.set({retryAfter: 0});
}
if (!THUPlatform.isWindows) chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.status !== 'complete' || tab.url?.startsWith('https://id.tsinghua.edu.cn/')) return;
  void serial(() => leaveAcademicSSO(id));
});
chrome.tabs.onRemoved.addListener(id => { void serial(async () => {
  if (!THUPlatform.isWindows) await leaveAcademicSSO(id);
  await chrome.storage.session.remove(key(id));
  const active = await chrome.storage.session.get('submitting');
  if (active.submitting?.tabId === id) await chrome.storage.session.remove('submitting');
}); });
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'install') void chrome.runtime.openOptionsPage();
});
