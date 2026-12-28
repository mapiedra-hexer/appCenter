const { contextBridge, ipcRenderer } = require('electron');

// Este preload corre en un mundo aislado (contextIsolation) en cada webview y en
// sus iframes. El bridge de notificaciones se ejecuta en el mundo de la página,
// antes que sus propios scripts, y avisa a main.js de lo que ocurre.

function installNotificationBridge(send) {
    const getPayload = (title, options) => ({
        title: String(title),
        body: options && options.body ? String(options.body) : '',
        tag: options && options.tag ? String(options.tag) : '',
        silent: Boolean(options && options.silent)
    });

    // new Notification(): Electron ya la muestra; solo se avisa de que ha
    // salido y de su clic, para poder activar la app correspondiente.
    const OriginalNotification = window.Notification;
    if (typeof OriginalNotification === 'function') {
        window.Notification = class Notification extends OriginalNotification {
            constructor(title, options) {
                super(title, options);

                if (OriginalNotification.permission === 'granted') {
                    send({ type: 'shown', ...getPayload(title, options) });
                    this.addEventListener('click', () => send({ type: 'click' }));
                }
            }
        };
    }

    // registration.showNotification(): Electron la descarta en silencio, así que
    // la muestra main.js. Sin permiso, la original rechaza la promesa.
    const registrationPrototype = window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype;
    if (registrationPrototype && typeof registrationPrototype.showNotification === 'function') {
        const originalShowNotification = registrationPrototype.showNotification;
        registrationPrototype.showNotification = function showNotification(title, options) {
            if (!OriginalNotification || OriginalNotification.permission !== 'granted') {
                return originalShowNotification.apply(this, arguments);
            }

            send({ type: 'show', ...getPayload(title, options) });
            return Promise.resolve();
        };
    }

    // setAppBadge(): cuántos pendientes hay. Sin número, la web solo pide un punto.
    const navigatorPrototype = Object.getPrototypeOf(window.navigator);
    const defineBadgeMethod = (name, method) => Object.defineProperty(navigatorPrototype, name, {
        configurable: true,
        writable: true,
        value: method
    });
    defineBadgeMethod('setAppBadge', (contents) => {
        const count = Number(contents) || 0;
        send({ type: 'badge', pending: contents === undefined || count > 0, count, focused: document.hasFocus() });
        return Promise.resolve();
    });
    defineBadgeMethod('clearAppBadge', () => {
        send({ type: 'badge', pending: false, count: 0, focused: document.hasFocus() });
        return Promise.resolve();
    });
}

contextBridge.executeInMainWorld({
    func: installNotificationBridge,
    args: [(message) => ipcRenderer.send('web-notification', message)]
});

window.addEventListener('wheel', (event) => {
    if (!event.altKey) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();

    ipcRenderer.sendToHost('appcenter-alt-wheel', {
        deltaX: event.deltaX,
        deltaY: event.deltaY
    });
}, { capture: true, passive: false });

window.addEventListener('keydown', (event) => {
    if (!event.altKey || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();

    ipcRenderer.sendToHost('appcenter-alt-arrow', {
        direction: event.key === 'ArrowDown' ? 1 : -1
    });
}, { capture: true });
