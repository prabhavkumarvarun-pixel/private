/**
 * The phone app's extras: the share sheet, the camera and notifications.
 *
 * In the Android and iPhone app (Capacitor), this uses the phone's own features. In a browser
 * it falls back to what the browser can do, so pages can call it the same way everywhere.
 *
 *   native.isApp                   true inside the phone app
 *   native.platform                'android', 'ios' or 'web'
 *   native.share({ title, text, url })   share sheet; copies the text where there is none
 *                                  -> 'shared' | 'copied' | 'cancelled'
 *   native.photo()                 camera or photo library -> { image, thumb } (JPEG data URLs), or null
 *   native.pushToken()             asks for notification permission, -> the app's push token
 *   native.pushOff()               stops notifications on this phone
 */
(function () {
  const C = window.Capacitor;
  const isApp = !!(C && C.isNativePlatform && C.isNativePlatform());
  const platform = isApp ? C.getPlatform() : 'web';
  const plugin = (name) => (isApp ? (C.Plugins && C.Plugins[name]) || (C.registerPlugin && C.registerPlugin(name)) : null);

  async function share({ title = '', text = '', url = '' } = {}) {
    const all = [text, url].filter(Boolean).join(text && url ? '\n' : '');
    try {
      const S = plugin('Share');
      if (S) { await S.share({ title, text, url: url || undefined, dialogTitle: title || 'Share' }); return 'shared'; }
      if (navigator.share) { await navigator.share({ title, text, url: url || undefined }); return 'shared'; }
    } catch (e) {
      const m = String(e && (e.message || e.name) || '');
      if (/cancel|abort/i.test(m)) return 'cancelled';
    }
    try { await navigator.clipboard.writeText(all); return 'copied'; } catch { return 'cancelled'; }
  }

  /** Shrink a picture to a sensible size for upload, plus a small preview. */
  function shrink(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const draw = (max, q) => {
          const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
          const c = document.createElement('canvas');
          c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
          const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
          return c.toDataURL('image/jpeg', q);
        };
        let image = draw(1800, 0.82);
        if (image.length > 1.9 * 1024 * 1024) image = draw(1400, 0.7);
        resolve({ image, thumb: draw(320, 0.7) });
      };
      img.onerror = () => reject(new Error('That picture could not be opened'));
      img.src = src;
    });
  }
  function pickFile() {
    return new Promise((resolve) => {
      const inp = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
      inp.setAttribute('capture', 'environment');
      inp.style.display = 'none';
      inp.addEventListener('change', () => {
        const f = inp.files && inp.files[0]; inp.remove();
        if (!f) return resolve(null);
        const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => resolve(null); r.readAsDataURL(f);
      });
      document.body.append(inp); inp.click();
    });
  }
  async function photo() {
    let src = null;
    const Cam = plugin('Camera');
    if (Cam) {
      try {
        const p = await Cam.getPhoto({ resultType: 'dataUrl', source: 'PROMPT', quality: 85, width: 2000, correctOrientation: true,
          promptLabelHeader: 'Receipt photo', promptLabelPhoto: 'Choose from photos', promptLabelPicture: 'Take a photo' });
        src = p && p.dataUrl;
      } catch (e) { if (/cancel/i.test(String(e && e.message))) return null; throw new Error('The camera could not be opened. Allow camera access for Supply List in your phone settings.'); }
    } else src = await pickFile();
    return src ? shrink(src) : null;
  }

  let tokenWait = null;
  async function pushToken() {
    const P = plugin('PushNotifications');
    if (!P) throw new Error('Notifications are not available here');
    let perm = await P.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') perm = await P.requestPermissions();
    if (perm.receive !== 'granted') throw new Error('Notifications are turned off for Supply List. Turn them on in your phone settings.');
    tokenWait = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The phone did not answer. Try again in a moment.')), 20000);
      P.addListener('registration', (x) => { clearTimeout(t); resolve(x.value); });
      P.addListener('registrationError', (e) => { clearTimeout(t); reject(new Error('This phone could not turn on notifications' + (e && e.error ? ` (${e.error})` : ''))); });
    });
    await P.register();
    const token = await tokenWait;
    localStorage.setItem('push-token', token);
    return token;
  }
  async function pushOff() {
    const P = plugin('PushNotifications');
    const token = localStorage.getItem('push-token');
    localStorage.removeItem('push-token');
    try { if (P && P.unregister) await P.unregister(); } catch {}
    return token;
  }

  // Tapping a notification opens the page it is about.
  if (isApp) {
    const P = plugin('PushNotifications');
    if (P) P.addListener('pushNotificationActionPerformed', (a) => {
      const url = a && a.notification && a.notification.data && a.notification.data.url;
      if (url && url.startsWith('/') && !url.startsWith('//') && location.pathname !== url) location.href = url;
    });
    document.documentElement.classList.add('in-app', 'in-app-' + platform);
    const A = plugin('App');
    if (A && A.addListener) A.addListener('backButton', backButton);
  }

  // The phone's Back button, the way phone apps behave (Android):
  // 1. close whatever is open on top (a dialog, photo, menu or sheet);
  // 2. go back to the page's first tab (Board, Shopping list, Businesses);
  // 3. from Admin or Platform opened from the board, return to the board;
  // 4. otherwise leave the app running in the background. It never goes back
  //    to the sign-in page or to the "Open the board" page.
  const shown = (e) => !!e && e.getClientRects().length > 0;
  function closeTopLayer() {
    const dlg = [...document.querySelectorAll('dialog[open]')].pop();
    if (dlg) { dlg.close(); return true; }
    const layer = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], .cbox-back, .rc-view')].filter(shown).pop()
      || document.querySelector('#side.open, #sheet.open, body.adm-on');
    if (!layer) return false;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  }
  function firstTab() {
    if (typeof window.appBack === 'function' && window.appBack()) return true;
    const tabs = [...document.querySelectorAll('button[data-tab]')].filter((b) => !b.classList.contains('adm-subtab'));
    const on = tabs.find((b) => b.classList.contains('active'));
    if (tabs.length && on && on !== tabs[0]) { tabs[0].click(); return true; }
    return false;
  }
  function cameFromBoard() {
    try {
      const r = new URL(document.referrer);
      return r.origin === location.origin && /^\/[^/]+$/.test(r.pathname) && !/^\/(admin|platform|signed-out)/.test(r.pathname);
    } catch { return false; }
  }
  function backButton() {
    if (closeTopLayer() || firstTab()) return;
    const secondary = /^\/(admin|platform)(\/|$)/.test(location.pathname);
    if (secondary && history.length > 1 && cameFromBoard()) { history.back(); return; }
    const A = plugin('App');
    if (A && A.minimizeApp) A.minimizeApp(); else if (A && A.exitApp) A.exitApp();
  }

  window.native = { isApp, platform, share, photo, pushToken, pushOff, shrink };
})();
