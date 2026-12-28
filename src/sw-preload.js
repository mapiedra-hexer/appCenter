const { contextBridge, ipcRenderer } = require('electron');

// Preload de los service workers de las webs (registrado en main.js).
// Electron descarta en silencio las notificaciones que un service worker lanza
// con registration.showNotification(): aquí se envían a main.js, que las muestra.

function installServiceWorkerNotificationBridge(send) {
    const prototype = self.ServiceWorkerRegistration && self.ServiceWorkerRegistration.prototype;
    if (!prototype || typeof prototype.showNotification !== 'function') {
        return;
    }

    const originalShowNotification = prototype.showNotification;
    prototype.showNotification = function showNotification(title, options) {
        // Sin permiso, la original rechaza la promesa como espera la web.
        if (!self.Notification || self.Notification.permission !== 'granted') {
            return originalShowNotification.apply(this, arguments);
        }

        send({
            type: 'show',
            title: String(title),
            body: options && options.body ? String(options.body) : '',
            tag: options && options.tag ? String(options.tag) : '',
            silent: Boolean(options && options.silent)
        });
        return Promise.resolve();
    };
}

contextBridge.executeInMainWorld({
    func: installServiceWorkerNotificationBridge,
    args: [(message) => ipcRenderer.send('web-notification', message)]
});
