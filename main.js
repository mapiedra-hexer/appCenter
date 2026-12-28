const { app, BrowserWindow, Notification, dialog, ipcMain, Menu, nativeImage, screen, session, shell, webContents } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const Store = require('./store');

let mainWindow;
const APP_USER_MODEL_ID = 'es.dobuss.appcenter';
const APP_NAME = 'AppCenter';
const shortcutRegisteredContents = new Set();
const popupReturnRegisteredContents = new Set();
const appIdByWebContentsId = new Map();
const popupTabMetaByWebContentsId = new Map();
const watchedServiceWorkers = new WeakSet();
const activeNotifications = new Map();
const MAX_ACTIVE_NOTIFICATIONS = 50;
const recentNotificationTimes = new Map();
const REPEATED_NOTIFICATION_WINDOW_MS = 3000;
// Estas webs solo avisan por push, que Electron no admite: se avisa cuando sube
// el contador de pendientes que publican con setAppBadge().
const PUSH_ONLY_HOSTS = new Set(['app.clickup.com']);
const badgeCountByAppId = new Map();
let systemBadgeClearTimer = null;
app.setName(APP_NAME);

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

function getChromeCompatibleUserAgent() {
  const chromeVersion = process.versions.chrome || '120.0.0.0';
  const platformToken = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : process.platform === 'linux'
      ? 'X11; Linux x86_64'
      : 'Windows NT 10.0; Win64; x64';

  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

function applyChromeCompatibleUserAgent(contents) {
  if (!contents || contents.isDestroyed() || typeof contents.setUserAgent !== 'function') {
    return;
  }

  contents.setUserAgent(getChromeCompatibleUserAgent());
}

function getAppIconPath(extension = process.platform === 'win32' ? 'ico' : 'png') {
  const iconFile = `appcenter.${extension}`;
  const iconDir = app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'icons')
    : path.join(__dirname, 'src', 'assets', 'icons');

  return path.join(iconDir, iconFile);
}

function isExternalProtocol(url) {
  try {
    const parsedUrl = new URL(url);
    return !['http:', 'https:', 'about:'].includes(parsedUrl.protocol);
  } catch (error) {
    return true;
  }
}

function isHttpOrHttpsUrl(url) {
  try {
    const parsedUrl = new URL(url);
    return ['http:', 'https:'].includes(parsedUrl.protocol);
  } catch (error) {
    return false;
  }
}

function getAppDefinitionForContents(contents) {
  if (!contents || contents.isDestroyed()) {
    return null;
  }

  const appId = appIdByWebContentsId.get(contents.id);
  if (!appId) {
    return null;
  }

  const apps = store.get('apps') || [];
  return apps.find(appDef => appDef.id === appId) || null;
}

function getPopupReturnHosts(appDef) {
  const hosts = new Set();

  try {
    hosts.add(new URL(appDef.url).hostname);
  } catch (error) {
    return hosts;
  }

  if (appDef.id === 'gchat') {
    hosts.add('chat.google.com');
    hosts.add('mail.google.com');
  }

  return hosts;
}

function getUrlHost(url) {
  try {
    return new URL(url).hostname;
  } catch (error) {
    return '';
  }
}

function isAuthOrLoginUrl(url) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (error) {
    return false;
  }

  const host = parsedUrl.hostname.toLowerCase();
  const pathname = parsedUrl.pathname.toLowerCase();
  const authHosts = [
    'accounts.google.com',
    'login.microsoftonline.com',
    'login.live.com',
    'appleid.apple.com',
    'github.com',
    'gitlab.com',
    'auth0.com',
    'okta.com'
  ];
  const authPathTokens = ['/login', '/signin', '/sign-in', '/oauth', '/authorize', '/sso', '/auth'];

  return authHosts.some(authHost => host === authHost || host.endsWith(`.${authHost}`))
    || authPathTokens.some(token => pathname.includes(token));
}

function isPopupReturnUrlForApp(appDef, targetUrl) {
  const host = getUrlHost(targetUrl);
  return Boolean(host && appDef && getPopupReturnHosts(appDef).has(host));
}

function shouldReturnPopupUrlToOpener(openerContents, targetUrl) {
  const appDef = getAppDefinitionForContents(openerContents);
  if (!appDef) {
    return false;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch (error) {
    return false;
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return false;
  }

  return getPopupReturnHosts(appDef).has(parsedUrl.hostname);
}

function shouldOpenAppLinksExternally(contents) {
  const appDef = getAppDefinitionForContents(contents);
  return !appDef || appDef.linkOpenMode !== 'internal';
}

function shouldOpenWindowExternally(contents, details) {
  if (!shouldOpenAppLinksExternally(contents) || !details || !isHttpOrHttpsUrl(details.url)) {
    return false;
  }

  const appDef = getAppDefinitionForContents(contents);
  if (isAuthOrLoginUrl(details.url) || isPopupReturnUrlForApp(appDef, details.url)) {
    return false;
  }

  return true;
}

function shouldOpenWindowAsInternalTab(contents, details) {
  const appDef = getAppDefinitionForContents(contents);
  return Boolean(appDef && appDef.linkOpenMode === 'internal' && details && isHttpOrHttpsUrl(details.url));
}

function requestInternalTab(contents, details) {
  const appDef = getAppDefinitionForContents(contents);
  if (!appDef || !mainWindow || mainWindow.isDestroyed()) {
    return false;
  }

  mainWindow.webContents.send('open-internal-tab', {
    appId: appDef.id,
    url: details.url,
    openerContentsId: contents.id,
    disposition: details.disposition
  });

  if (!mainWindow.isFocused()) {
    mainWindow.show();
    mainWindow.focus();
  }

  return true;
}

function returnPopupUrlToOpener(openerContents, popupWindow, targetUrl) {
  if (!shouldReturnPopupUrlToOpener(openerContents, targetUrl)) {
    return false;
  }

  if (!openerContents || openerContents.isDestroyed()) {
    return false;
  }

  openerContents.loadURL(targetUrl);

  if (popupWindow && !popupWindow.isDestroyed()) {
    popupWindow.close();
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }

  return true;
}

function closeInternalTabByContentsId(contentsId) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.webContents.send('close-internal-tab-by-contents-id', { contentsId });
}

function setupInternalTabReturnToOpener(contents) {
  if (!contents || contents.isDestroyed()) {
    return;
  }

  const meta = popupTabMetaByWebContentsId.get(contents.id);
  if (!meta || meta.returnRegistered) {
    return;
  }

  meta.returnRegistered = true;
  popupTabMetaByWebContentsId.set(contents.id, meta);

  const handleNavigation = (event, targetUrl) => {
    const openerContents = webContents.fromId(meta.openerContentsId);
    if (!openerContents || openerContents.isDestroyed()) {
      return;
    }

    if (returnPopupUrlToOpener(openerContents, null, targetUrl)) {
      if (event) {
        event.preventDefault();
      }
      closeInternalTabByContentsId(contents.id);
    }
  };

  contents.on('will-navigate', handleNavigation);
  contents.on('will-redirect', handleNavigation);
  contents.on('did-navigate', handleNavigation);
}

function setupPopupReturnToOpener(contents) {
  if (!contents || contents.isDestroyed() || popupReturnRegisteredContents.has(contents.id)) {
    return;
  }

  popupReturnRegisteredContents.add(contents.id);

  contents.on('did-create-window', (popupWindow, details) => {
    if (!popupWindow || popupWindow.isDestroyed()) {
      return;
    }

    const popupContents = popupWindow.webContents;
    setupWebContentsHandlers(popupContents);

    if (details && details.url) {
      returnPopupUrlToOpener(contents, popupWindow, details.url);
    }

    const handlePopupNavigation = (event, targetUrl) => {
      if (returnPopupUrlToOpener(contents, popupWindow, targetUrl) && event) {
        event.preventDefault();
      }
    };

    popupContents.on('will-navigate', handlePopupNavigation);
    popupContents.on('will-redirect', handlePopupNavigation);
    popupContents.on('did-navigate', (event, targetUrl) => {
      returnPopupUrlToOpener(contents, popupWindow, targetUrl);
    });
  });

  contents.once('destroyed', () => {
    popupReturnRegisteredContents.delete(contents.id);
    popupTabMetaByWebContentsId.delete(contents.id);
  });
}

function setupWebContentsHandlers(contents) {
  if (!contents || contents.isDestroyed()) {
    return;
  }

  applyChromeCompatibleUserAgent(contents);
  setupKeyboardShortcuts(contents);
  setupPopupReturnToOpener(contents);

  contents.setWindowOpenHandler((details) => {
    const { url } = details;
    if (isExternalProtocol(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }

    if (shouldOpenWindowExternally(contents, details)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }

    if (shouldOpenWindowAsInternalTab(contents, details) && requestInternalTab(contents, details)) {
      return { action: 'deny' };
    }

    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 1000,
        height: 760,
        parent: mainWindow,
        modal: false,
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          webviewTag: false
        }
      }
    };
  });
}

function getFunctionKeyIndex(input) {
  const match = input && input.key ? input.key.match(/^F(\d+)$/) : null;
  if (!match) {
    return null;
  }

  const keyNumber = Number(match[1]);
  if (!Number.isInteger(keyNumber) || keyNumber < 1 || keyNumber > 24) {
    return null;
  }

  return keyNumber - 1;
}

function setupKeyboardShortcuts(contents) {
  if (!contents || contents.isDestroyed() || shortcutRegisteredContents.has(contents.id)) {
    return;
  }

  shortcutRegisteredContents.add(contents.id);

  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') {
      return;
    }

    if (input.key === 'F12' && (input.control || input.meta)) {
      if (mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents) {
        mainWindow.webContents.toggleDevTools();
      }
      event.preventDefault();
      return;
    }

    if (input.key.toLowerCase() === 'r' && (input.control || input.meta) && !input.alt && !input.shift) {
      sendMenuCommand('reload-active-app');
      event.preventDefault();
      return;
    }

    const appIndex = getFunctionKeyIndex(input);
    if (appIndex === null) {
      return;
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('activate-app-index', { appIndex });
      event.preventDefault();
    }
  });

  contents.once('destroyed', () => {
    shortcutRegisteredContents.delete(contents.id);
  });
}

function sendMenuCommand(command) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.webContents.send('menu-command', { command });
}

function showNavigationHelp() {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Navegación y atajos',
    message: 'Navegación y atajos de teclado',
    detail: [
      'Ctrl + R: refrescar la app activa.',
      'Alt + Izquierda / Alt + Derecha: ir atrás o adelante en la app activa.',
      'Scroll sobre la barra lateral: cambiar de app.',
      'Alt + Scroll: cambiar de app desde cualquier app web.',
      'Alt + Arriba / Alt + Abajo: cambiar a la app anterior o siguiente.',
      'F1-F24: abrir apps por posición en la barra lateral.',
      'Ctrl + ,: abrir configuración.',
      'Ctrl + Q o Alt + F4: salir de AppCenter.'
    ].join('\n'),
    buttons: ['Aceptar']
  });
}

function openBasicDocumentation() {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Documentación básica',
    message: 'Documentación básica de AppCenter',
    detail: [
      'AppCenter centraliza aplicaciones web en una ventana única.',
      '',
      'Usa la barra lateral para cambiar entre apps. El scroll sobre esa barra cambia rápidamente de app, y Alt + scroll permite hacerlo incluso cuando el foco está dentro de una web.',
      '',
      'Puedes refrescar la app activa con Ctrl + R, volver con Alt + Izquierda y avanzar con Alt + Derecha.',
      '',
      'La configuración permite gestionar las apps visibles y el modo de apertura de enlaces.'
    ].join('\n'),
    buttons: ['Aceptar', 'Abrir README'],
    defaultId: 0,
    cancelId: 0
  }).then(({ response }) => {
    if (response !== 1) {
      return;
    }

    const readmePath = path.join(__dirname, 'README.md');
    shell.openPath(readmePath).then((errorMessage) => {
      if (!errorMessage) {
        return;
      }

      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'README no disponible',
        message: 'No se pudo abrir README.md',
        detail: errorMessage,
        buttons: ['Aceptar']
      });
    });
  }).catch((error) => {
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Documentación básica',
      message: 'No se pudo mostrar la documentación básica',
      detail: error ? error.message : 'Error desconocido',
      buttons: ['Aceptar']
    });
  });
}

function createApplicationMenu() {
  const template = [
    {
      label: 'Archivo',
      submenu: [
        {
          label: 'Configuración',
          accelerator: 'CommandOrControl+,',
          click: () => sendMenuCommand('show-settings')
        },
        { type: 'separator' },
        {
          label: 'Salir de la aplicación',
          accelerator: 'CommandOrControl+Q',
          click: () => app.quit()
        },
        {
          label: 'Salir de la aplicación',
          accelerator: 'Alt+F4',
          visible: false,
          click: () => app.quit()
        }
      ]
    },
    {
      label: 'Navegación',
      submenu: [
        {
          label: 'Refrescar app activa',
          accelerator: 'CommandOrControl+R',
          click: () => sendMenuCommand('reload-active-app')
        },
        { type: 'separator' },
        {
          label: 'Atrás',
          accelerator: 'Alt+Left',
          click: () => sendMenuCommand('go-back')
        },
        {
          label: 'Adelante',
          accelerator: 'Alt+Right',
          click: () => sendMenuCommand('go-forward')
        },
        { type: 'separator' },
        {
          label: 'App anterior',
          accelerator: 'Alt+Up',
          click: () => sendMenuCommand('previous-app')
        },
        {
          label: 'App siguiente',
          accelerator: 'Alt+Down',
          click: () => sendMenuCommand('next-app')
        }
      ]
    },
    {
      label: 'Ayuda',
      submenu: [
        {
          label: 'Instrucciones de navegación y atajos',
          accelerator: 'CommandOrControl+F1',
          click: showNavigationHelp
        },
        {
          label: 'Documentación básica',
          accelerator: 'CommandOrControl+F2',
          click: openBasicDocumentation
        }
      ]
    }
  ];

  return Menu.buildFromTemplate(template);
}

function setTrackedWebContentsAudioMuted(muted) {
  for (const contentsId of appIdByWebContentsId.keys()) {
    const contents = webContents.fromId(contentsId);
    if (contents && !contents.isDestroyed() && typeof contents.setAudioMuted === 'function') {
      contents.setAudioMuted(muted);
    }
  }
}

function clearSystemNotificationBadge() {
  if (typeof app.setBadgeCount === 'function') {
    app.setBadgeCount(0);
  }

  if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setOverlayIcon === 'function') {
    mainWindow.setOverlayIcon(null, '');
  }
}

function startSystemBadgeGuard() {
  clearSystemNotificationBadge();

  if (systemBadgeClearTimer) {
    return;
  }

  systemBadgeClearTimer = setInterval(clearSystemNotificationBadge, 1000);
  if (typeof systemBadgeClearTimer.unref === 'function') {
    systemBadgeClearTimer.unref();
  }
}

function getAppDefinitionById(appId) {
  const apps = store.get('apps') || [];
  return apps.find(appDef => appDef.id === appId) || null;
}

// Un service worker no pertenece a ninguna webview: se busca la app por su scope.
// Gmail y Google Chat pueden compartir dominio, por eso manda la ruta completa.
function resolveAppIdForUrl(url) {
  const host = getUrlHost(url);
  if (!host) {
    return null;
  }

  const definitions = (store.get('apps') || [])
    .filter(appDef => appDef.enabled && isHttpOrHttpsUrl(appDef.url))
    .map(appDef => ({ appId: appDef.id, url: new URL(appDef.url).href }));
  const pages = [];
  for (const [contentsId, appId] of appIdByWebContentsId) {
    const contents = webContents.fromId(contentsId);
    if (contents && !contents.isDestroyed()) {
      pages.push({ appId, url: contents.getURL(), frames: contents.mainFrame.framesInSubtree });
    }
  }

  const hasAppHost = ({ appId }) => definitions.some(item => item.appId === appId && getUrlHost(item.url) === host);
  const pagesInScope = pages.filter(page => page.url.startsWith(url));
  const match = pagesInScope.find(hasAppHost)
    || pagesInScope[0]
    || definitions.find(item => item.url.startsWith(url))
    || pages.find(page => page.frames.some(frame => frame.url.startsWith(url)))
    || definitions.find(item => getUrlHost(item.url) === host)
    || pages.find(page => getUrlHost(page.url) === host);

  return match ? match.appId : null;
}

// Traza opcional para diagnosticar qué vía usa cada web. Nunca incluye el contenido.
function traceNotification(appId, source, result) {
  if (process.env.APPCENTER_DEBUG_NOTIFICATIONS === '1') {
    console.log(`[Notificaciones] app=${appId || 'desconocida'} via=${source} resultado=${result}`);
  }
}

function openAppFromNotification(appId) {
  clearSystemNotificationBadge();

  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();

  if (appId) {
    mainWindow.webContents.send('activate-app', { appId });
  }
}

function showAppCenterNotification({ appId, title, body, tag, silent, sourceUrl }) {
  if (!Notification.isSupported()) {
    return;
  }

  const appDef = getAppDefinitionById(appId);
  const appName = appDef && appDef.name ? appDef.name : getUrlHost(sourceUrl) || 'Aplicación';
  const notificationTitle = title && title !== appName
    ? `${appName}: ${title}`
    : appName;
  const notificationBody = body || 'Nueva notificación';

  const notification = new Notification({
    title: notificationTitle,
    body: notificationBody,
    icon: getAppIconPath('png'),
    silent: silent || isFocusModeActive()
  });

  // Con el mismo tag, el aviso nuevo sustituye al anterior.
  const notificationKey = tag ? `${appId}\n${tag}` : Symbol(appId || 'app');
  const previousNotification = activeNotifications.get(notificationKey);
  if (previousNotification) {
    activeNotifications.delete(notificationKey);
    previousNotification.close();
  }

  // Sin una referencia viva, el recolector de basura se lleva el evento click.
  activeNotifications.set(notificationKey, notification);
  if (activeNotifications.size > MAX_ACTIVE_NOTIFICATIONS) {
    activeNotifications.delete(activeNotifications.keys().next().value);
  }
  const releaseNotification = () => {
    if (activeNotifications.get(notificationKey) === notification) {
      activeNotifications.delete(notificationKey);
    }
  };

  notification.on('show', clearSystemNotificationBadge);
  notification.on('close', (details) => {
    clearSystemNotificationBadge();

    // Si caduca, Windows la guarda en el centro de notificaciones y aún se puede pulsar.
    if (!details || details.reason !== 'timedOut') {
      releaseNotification();
    }
  });
  notification.on('failed', (event, error) => {
    console.error(`[Notificaciones] Windows rechazó un aviso de ${appName}:`, error);
    releaseNotification();
  });
  notification.on('click', () => {
    releaseNotification();
    openAppFromNotification(appId);
  });

  notification.show();
  clearSystemNotificationBadge();
}

// Algunas webs lanzan el mismo aviso por dos vías a la vez: solo se muestra uno.
function isRepeatedNotification({ appId, title, body, tag }) {
  const now = Date.now();
  for (const [key, time] of recentNotificationTimes) {
    if (now - time > REPEATED_NOTIFICATION_WINDOW_MS) {
      recentNotificationTimes.delete(key);
    }
  }

  const notificationKey = [appId || '', title, body, tag].join('\n');
  if (recentNotificationTimes.has(notificationKey)) {
    return true;
  }

  recentNotificationTimes.set(notificationKey, now);
  return false;
}

function markRendererAppNotification(appId) {
  if (!appId || !mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.webContents.send('mark-app-notification', { appId });
}

function notifyBadgeIncrease({ appId, message, source, sourceUrl }) {
  if (!appId || !PUSH_ONLY_HOSTS.has(getUrlHost(sourceUrl))) {
    return;
  }

  const count = Number(message.count) || 0;
  const previousCount = badgeCountByAppId.get(appId);
  badgeCountByAppId.set(appId, count);

  // El primer valor son los pendientes que ya había al abrir la app.
  if (previousCount === undefined || count <= previousCount || message.focused === true) {
    return;
  }

  showAppCenterNotification({
    appId,
    title: '',
    body: count === 1 ? 'Tienes 1 notificación pendiente' : `Tienes ${count} notificaciones pendientes`,
    tag: 'pendientes',
    silent: false,
    sourceUrl
  });
  traceNotification(appId, `${source}:contador`, 'mostrada por AppCenter');
}

function handleWebNotification({ appId, message, source, sourceUrl }) {
  if (!message || typeof message !== 'object') {
    return;
  }

  if (message.type === 'click') {
    openAppFromNotification(appId);
    return;
  }

  if (message.type === 'badge') {
    if (appId && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app-badge-changed', { appId, pending: message.pending === true });
    }
    traceNotification(appId, `${source}:badge`, message.pending === true ? 'pendientes' : 'sin pendientes');
    notifyBadgeIncrease({ appId, message, source, sourceUrl });
    return;
  }

  if (message.type !== 'show' && message.type !== 'shown') {
    return;
  }

  const notification = {
    appId,
    title: String(message.title || '').trim(),
    body: String(message.body || '').trim(),
    tag: String(message.tag || '').trim(),
    silent: message.silent === true,
    sourceUrl
  };
  const isRepeated = isRepeatedNotification(notification);
  markRendererAppNotification(appId);

  if (message.type === 'shown') {
    traceNotification(appId, source, 'mostrada por la web');
    return;
  }

  if (isRepeated) {
    traceNotification(appId, source, 'repetida, omitida');
    return;
  }

  showAppCenterNotification(notification);
  traceNotification(appId, source, 'mostrada por AppCenter');
}

function watchServiceWorkerNotifications(electronSession) {
  electronSession.registerPreloadScript({
    type: 'service-worker',
    filePath: path.join(__dirname, 'src', 'sw-preload.js')
  });

  electronSession.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
    if (runningStatus !== 'starting') {
      return;
    }

    const worker = electronSession.serviceWorkers.getWorkerFromVersionID(versionId);
    if (!worker || watchedServiceWorkers.has(worker)) {
      return;
    }

    const scope = worker.scope;
    watchedServiceWorkers.add(worker);
    worker.ipc.on('web-notification', (event, message) => {
      handleWebNotification({
        appId: resolveAppIdForUrl(scope),
        message,
        source: 'service-worker',
        sourceUrl: scope
      });
    });
  });
}

function configureNotificationPermissions(electronSession) {
  if (!electronSession) {
    return;
  }

  electronSession.setPermissionRequestHandler((contents, permission, callback) => {
    if (permission === 'notifications') {
      clearSystemNotificationBadge();
    }

    callback(true);
  });

  if (typeof electronSession.setPermissionCheckHandler === 'function') {
    electronSession.setPermissionCheckHandler((contents, permission) => {
      if (permission === 'notifications') {
        clearSystemNotificationBadge();
      }

      return true;
    });
  }
}

const store = new Store({
  configName: 'user-preferences',
  defaults: {
    apps: [],
    windowState: null,
    focusMode: {
      active: false,
      endTime: null
    }
  }
});

const DEFAULT_WINDOW_STATE = {
  width: 1200,
  height: 800
};

function getInitialWindowState() {
  const savedState = store.get('windowState');

  if (!isValidWindowState(savedState)) {
    return DEFAULT_WINDOW_STATE;
  }

  const savedBounds = {
    x: savedState.x,
    y: savedState.y,
    width: savedState.width,
    height: savedState.height
  };

  if (!isWindowVisibleOnAnyDisplay(savedBounds)) {
    return DEFAULT_WINDOW_STATE;
  }

  return {
    ...savedBounds,
    isMaximized: savedState.isMaximized === true
  };
}

function isValidWindowState(state) {
  return state
    && Number.isInteger(state.width)
    && Number.isInteger(state.height)
    && Number.isInteger(state.x)
    && Number.isInteger(state.y)
    && state.width >= 800
    && state.height >= 600;
}

function isWindowVisibleOnAnyDisplay(bounds) {
  return screen.getAllDisplays().some((display) => rectanglesOverlap(bounds, display.workArea));
}

function rectanglesOverlap(first, second) {
  return first.x < second.x + second.width
    && first.x + first.width > second.x
    && first.y < second.y + second.height
    && first.y + first.height > second.y;
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  const bounds = mainWindow.isMaximized()
    ? mainWindow.getNormalBounds()
    : mainWindow.getBounds();

  store.set('windowState', {
    ...bounds,
    isMaximized: mainWindow.isMaximized()
  });
}

function createWindow () {
  const appIcon = nativeImage.createFromPath(getAppIconPath());
  const initialWindowState = getInitialWindowState();
  mainWindow = new BrowserWindow({
    width: initialWindowState.width,
    height: initialWindowState.height,
    x: initialWindowState.x,
    y: initialWindowState.y,
    icon: appIcon,
    autoHideMenuBar: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webviewTag: true
    }
  });

  if (initialWindowState.isMaximized) {
    mainWindow.maximize();
  }

  if (process.platform === 'win32') {
    mainWindow.setIcon(appIcon);
  }

  clearSystemNotificationBadge();

  const applicationMenu = createApplicationMenu();
  Menu.setApplicationMenu(applicationMenu);
  mainWindow.setMenu(applicationMenu);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  setupKeyboardShortcuts(mainWindow.webContents);

  // Carga el preload también en los iframes de las webs (Google Chat avisa desde ahí).
  // Como atributo del webview no sirve: Electron lo iguala al valor de esta ventana.
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences) => {
    webPreferences.nodeIntegrationInSubFrames = true;
  });

  mainWindow.on('close', saveWindowState);
  mainWindow.on('focus', clearSystemNotificationBadge);
  mainWindow.on('show', clearSystemNotificationBadge);
}

function setupAutoUpdater() {
  // Evita ruido de logs y permite que el update se aplique cuando el usuario confirme.
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    if (mainWindow) {
      mainWindow.webContents.send('updater:checking');
    }
  });

  autoUpdater.on('update-available', (info) => {
    if (mainWindow) {
      mainWindow.webContents.send('updater:available', info);
    }
  });

  autoUpdater.on('update-not-available', (info) => {
    if (mainWindow) {
      mainWindow.webContents.send('updater:not-available', info);
    }
  });

  autoUpdater.on('download-progress', (progress) => {
    if (mainWindow) {
      mainWindow.webContents.send('updater:progress', progress);
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    if (mainWindow) {
      mainWindow.webContents.send('updater:downloaded', info);
    }
  });

  autoUpdater.on('error', (error) => {
    if (mainWindow) {
      mainWindow.webContents.send('updater:error', error ? error.message : 'Error desconocido en auto-update');
    }
  });
}

app.whenReady().then(() => {
  startSystemBadgeGuard();
  const chromeCompatibleUserAgent = getChromeCompatibleUserAgent();
  app.userAgentFallback = chromeCompatibleUserAgent;
  session.defaultSession.setUserAgent(chromeCompatibleUserAgent);
  configureNotificationPermissions(session.defaultSession);
  watchServiceWorkerNotifications(session.defaultSession);

  // Interceptar intentos de abrir nueva ventana (popups, OAuth, target=_blank, window.open...)
  // desde cualquier webContents de la app, incluyendo webviews internos
  app.on('web-contents-created', (event, contents) => {
    setupWebContentsHandlers(contents);
  });

  createWindow();
  setupAutoUpdater();

  // Solo comprobar updates en app empaquetada para evitar ruido en desarrollo.
  if (app.isPackaged) {
    autoUpdater.checkForUpdates();
  }

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('setup-webview-handlers', (event, { wvContentsId, appId, isPopupTab = false, openerContentsId = null }) => {
  const contents = webContents.fromId(wvContentsId);
  if (contents && appId) {
    if (!appIdByWebContentsId.has(wvContentsId)) {
      contents.once('destroyed', () => appIdByWebContentsId.delete(wvContentsId));
    }
    appIdByWebContentsId.set(wvContentsId, appId);
    if (isPopupTab && openerContentsId) {
      const existingMeta = popupTabMetaByWebContentsId.get(contents.id);
      popupTabMetaByWebContentsId.set(contents.id, {
        appId,
        openerContentsId,
        returnRegistered: existingMeta ? existingMeta.returnRegistered === true : false
      });
    }
    if (isFocusModeActive() && typeof contents.setAudioMuted === 'function') {
      contents.setAudioMuted(true);
    }
  }
  setupWebContentsHandlers(contents);
  setupInternalTabReturnToOpener(contents);
});

ipcMain.on('web-notification', (event, message) => {
  const sourceUrl = event.sender.getURL();
  handleWebNotification({
    appId: appIdByWebContentsId.get(event.sender.id) || resolveAppIdForUrl(sourceUrl),
    message,
    source: 'pagina',
    sourceUrl
  });
});

ipcMain.handle('updater:check', async () => {
  if (!app.isPackaged) {
    return { ok: false, reason: 'Auto-update solo disponible en app empaquetada.' };
  }

  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error ? error.message : 'No se pudo comprobar actualizaciones.' };
  }
});

ipcMain.handle('updater:install', async () => {
  autoUpdater.quitAndInstall();
  return { ok: true };
});

ipcMain.handle('app:get-info', () => ({
  name: app.getName(),
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  packaged: app.isPackaged
}));

// Memoria aproximada por app. Cada web puede usar varios procesos (iframes) y dos
// apps del mismo dominio pueden compartir uno: esa parte se devuelve aparte.
function getMemoryUsage() {
  const megabytesByPid = new Map(app.getAppMetrics().map(({ pid, memory }) => (
    [pid, (memory.privateBytes || memory.workingSetSize) / 1024]
  )));
  const appIdsByPid = new Map();

  for (const [contentsId, appId] of appIdByWebContentsId) {
    const contents = webContents.fromId(contentsId);
    if (!contents || contents.isDestroyed()) {
      continue;
    }

    for (const frame of contents.mainFrame.framesInSubtree) {
      const appIds = appIdsByPid.get(frame.osProcessId) || new Set();
      appIdsByPid.set(frame.osProcessId, appIds.add(appId));
    }
  }

  const apps = {};
  for (const [pid, appIds] of appIdsByPid) {
    for (const appId of appIds) {
      const usage = apps[appId] || { megabytes: 0, sharedMegabytes: 0, sharedWith: [] };
      if (appIds.size === 1) {
        usage.megabytes += megabytesByPid.get(pid) || 0;
      } else {
        usage.sharedMegabytes += megabytesByPid.get(pid) || 0;
        usage.sharedWith = Array.from(new Set([...usage.sharedWith, ...appIds])).filter(id => id !== appId);
      }
      apps[appId] = usage;
    }
  }

  return {
    apps,
    totalMegabytes: Array.from(megabytesByPid.values()).reduce((total, megabytes) => total + megabytes, 0)
  };
}

ipcMain.handle('app:get-memory', () => getMemoryUsage());

const UNLOAD_TIMEOUT_MS = 3000;

// Descarga una web navegando a about:blank, que respeta su beforeunload: si avisa
// de cambios sin guardar, sigue intacta y devuelve false. contents.close() con
// waitForBeforeUnload no sirve aquí, porque destruye el webview igualmente.
function unloadWebContents(contents) {
  if (!contents || contents.isDestroyed()) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const finish = (unloaded) => {
      clearTimeout(timeout);
      contents.off('will-prevent-unload', handlePrevented);
      contents.off('did-navigate', handleNavigated);
      contents.off('destroyed', handleDestroyed);
      resolve(unloaded);
    };
    const handlePrevented = () => finish(false);
    const handleNavigated = (event, url) => {
      if (url === 'about:blank') {
        finish(true);
      }
    };
    const handleDestroyed = () => finish(true);
    const timeout = setTimeout(() => {
      contents.stop();
      finish(false);
    }, UNLOAD_TIMEOUT_MS);

    contents.on('will-prevent-unload', handlePrevented);
    contents.on('did-navigate', handleNavigated);
    contents.on('destroyed', handleDestroyed);
    // El resultado lo dan los eventos; la promesa se rechaza si la web lo impide.
    contents.loadURL('about:blank').catch(() => {});
  });
}

ipcMain.handle('app:unload-webview', (event, { contentsId }) => unloadWebContents(webContents.fromId(contentsId)));

// IPC: Configuración
ipcMain.handle('get-config', () => store.get('apps'));
ipcMain.handle('save-config', (event, apps) => {
    store.set('apps', apps);
    return true;
});

let focusModeTimer = null;

function normalizeFocusMode(focusMode) {
    if (!focusMode || !focusMode.active) {
        return { active: false, endTime: null };
    }

    const endTime = Number.isFinite(focusMode.endTime) ? focusMode.endTime : null;
    const active = endTime === null || endTime > Date.now();

    return {
        active,
        endTime: active ? endTime : null
    };
}

function isFocusModeActive() {
    const focusState = normalizeFocusMode(store.get('focusMode'));

    if (!focusState.active) {
        endFocusMode();
        return false;
    }

    scheduleFocusModeTimer(focusState);
    return true;
}

function scheduleFocusModeTimer(focusMode = store.get('focusMode')) {
    if (focusModeTimer) {
        clearTimeout(focusModeTimer);
        focusModeTimer = null;
    }

    const normalized = normalizeFocusMode(focusMode);

    if (!normalized.active || normalized.endTime === null) {
        return;
    }

    const delay = Math.max(0, normalized.endTime - Date.now());
    focusModeTimer = setTimeout(() => {
        endFocusMode();
    }, delay);
}

function syncFocusSuppressionState() {
    const active = isFocusModeActive();
    setTrackedWebContentsAudioMuted(active);
}

function endFocusMode() {
    const prevMode = store.get('focusMode') || { active: false };

    if (!prevMode.active) {
        return;
    }

    if (focusModeTimer) {
        clearTimeout(focusModeTimer);
        focusModeTimer = null;
    }

    store.set('focusMode', { active: false, endTime: null });
    setTrackedWebContentsAudioMuted(false);

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('focus-mode-changed', { active: false, endTime: null });
    }
}

// Focus state handle
ipcMain.handle('get-focus-mode', () => {
    const savedFocusMode = store.get('focusMode');
    const focusMode = normalizeFocusMode(savedFocusMode);

    if (savedFocusMode && savedFocusMode.active && !focusMode.active) {
        endFocusMode();
        return { active: false, endTime: null };
    }

    store.set('focusMode', focusMode);
    scheduleFocusModeTimer(focusMode);
    return focusMode;
});

ipcMain.handle('set-focus-mode', (event, focusMode) => {
    const prevMode = store.get('focusMode') || { active: false };
    const prevState = prevMode.active;
    const nextMode = normalizeFocusMode(focusMode);
    store.set('focusMode', nextMode);
    scheduleFocusModeTimer(nextMode);
    syncFocusSuppressionState();
    
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('focus-mode-changed', nextMode);
    }

    return nextMode;
});
