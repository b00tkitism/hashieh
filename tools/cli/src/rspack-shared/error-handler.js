(function () {
  let errorEl = null;
  function showGlobalErrorPage() {
    if (errorEl) {
      return;
    }

    errorEl = document.createElement('div');
    errorEl.innerHTML = [
      '<style>',
      '.gue {display:flex;flex-direction:column;align-items:center;justify-content:center;width:380px;}',
      '.gue img{width:380px;}',
      '.gue div{padding:16px 40px 0 40px;text-align:center;}',
      '.gue .p1{color:#141414;line-height:24px;font-weight:500;}',
      '.gue .p2{color:#7A7A7A;line-height:22px;}',
      '</style>',
      '<div class="gue">',
      '<img src="https://cdn.affine.pro/error.png" />',
      '<div>',
      '<p class="p1">Unsupported Environment</p>',
      '<p class="p2">',
      'It looks like AFFiNE cannot run in this environment.',
      "Please ensure you are using a supported browser or update your device's operating system to the latest version.",
      'If the issue persists, visit our <a href="https://github.com/toeverything/AFFiNE/issues">support page</a> for further assistance.',
      '</p>',
      '</div>',
      '</div>',
    ].join('');
    errorEl.setAttribute(
      'style',
      'position:absolute;top:0;left:0;height:100vh;width:100vw;display:flex;flex-direction:column;align-items:center;justify-content:center;background:white;z-index:999;'
    );
    document.body.append(errorEl);
  }

  const sentences = {
    en: ['The page did not load. Check the connection and reload.', 'Reload'],
    fa: [
      'صفحه بارگذاری نشد. اتصال را بررسی و دوباره بارگذاری کنید.',
      'بارگذاری دوباره',
    ],
    ar: [
      'لم يتم تحميل الصفحة. تحقق من الاتصال ثم أعد التحميل.',
      'إعادة التحميل',
    ],
    zh: ['页面未能加载。请检查网络连接后重新加载。', '重新加载'],
  };

  /** Instead of an empty page, when a file of the start is lost. */
  function showReload() {
    if (errorEl) {
      return;
    }

    let language = navigator.language;
    try {
      language =
        JSON.parse(localStorage.getItem('global-cache:i18n_lng')) || language;
    } catch {
      // The language of the browser is good enough.
    }
    language = language.split('-')[0];
    const [sentence, reload] = sentences[language] || sentences.en;

    errorEl = document.createElement('div');
    errorEl.id = 'start-failed';
    errorEl.setAttribute('role', 'alert');
    errorEl.lang = sentences[language] ? language : 'en';
    errorEl.dir = language === 'fa' || language === 'ar' ? 'rtl' : 'ltr';
    errorEl.setAttribute(
      'style',
      'position:fixed;inset:0;z-index:999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px;text-align:center;font:16px/1.5 system-ui,sans-serif;color-scheme:light dark;background:Canvas;color:CanvasText;'
    );
    const text = document.createElement('p');
    text.textContent = sentence;
    const button = document.createElement('button');
    button.textContent = reload;
    button.setAttribute('style', 'font:inherit;padding:8px 24px;');
    button.onclick = function () {
      location.reload();
    };
    errorEl.append(text, button);
    document.body.append(errorEl);
  }

  /**
   * Loads a file of the start once more. The scripts of the start wait for each
   * other, so it does not matter which of them comes last.
   *
   * @param lost {HTMLScriptElement|HTMLLinkElement}
   */
  function loadAgain(lost) {
    const again = document.createElement(lost.localName);
    for (const { name, value } of lost.attributes) {
      again.setAttribute(name, value);
    }
    again.onerror = showReload;
    setTimeout(function () {
      lost.replaceWith(again);
    }, 1000);
  }

  /** The first files are there then, and a later script is none of them. */
  function hasStarted() {
    return !!document.getElementById('app')?.firstChild;
  }

  function watchFilesOfTheStart() {
    // The browser waits for the styles before it runs this script.
    document.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
      if (!link.sheet) {
        loadAgain(link);
      }
    });
    // The files that the app loads itself are in the head.
    document.body.addEventListener(
      'error',
      function ({ target }) {
        if (
          target instanceof HTMLScriptElement &&
          target.parentNode === document.body &&
          !target.onerror &&
          !hasStarted()
        ) {
          loadAgain(target);
        }
      },
      true
    );
    globalThis.addEventListener('app-start-failed', showReload);
  }

  /**
   * @param event {PromiseRejectionEvent|ErrorEvent}
   */
  function handler(event) {
    let error;

    if ('error' in event) {
      error =
        event.error ||
        (event.message === 'Script error.'
          ? new SyntaxError(event.message)
          : new Error(event.message));
    } else {
      error = event.reason;
    }

    console.error('unhandled unrecoverable error', error);

    const shouldCache =
      // syntax error
      error && error instanceof SyntaxError;

    if (!shouldCache) {
      return;
    }

    event.stopImmediatePropagation();
    // A server sends a page instead of a file of another version that is gone.
    if (error.message.includes("'<'")) {
      showReload();
    } else {
      showGlobalErrorPage();
    }
  }

  function registerGlobalErrorHandler() {
    if (typeof document !== 'undefined') {
      globalThis.addEventListener('unhandledrejection', handler);
      globalThis.addEventListener('error', handler);

      return function () {
        globalThis.removeEventListener('unhandledrejection', handler);
        globalThis.removeEventListener('error', handler);
      };
    }

    return null;
  }

  function unregisterRegisterGlobalErrorHandler(fn) {
    if (typeof fn === 'function') {
      const app = document.getElementById('app');
      if (app) {
        let ob = new MutationObserver(function () {
          fn();
          ob.disconnect();
          ob = null;
        });

        ob.observe(app, { childList: true });
      }
    }
  }

  function ensureBasicEnvironment() {
    const globals = [
      'Promise',
      'Map',
      'fetch',
      'customElements',
      'MutationObserver',
    ];

    // oxlint-disable-next-line typescript/prefer-for-of
    for (let i = 0; i < globals.length; i++) {
      if (!(globals[i] in globalThis)) {
        showGlobalErrorPage();
        return;
      }
    }
  }

  ensureBasicEnvironment();
  watchFilesOfTheStart();
  const goodtogo = registerGlobalErrorHandler();
  unregisterRegisterGlobalErrorHandler(goodtogo);
})();
