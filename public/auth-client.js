/*
 * auth-client.js - login tokens for the browser pages.
 *
 * Loaded first on the teacher, form teacher, exam office and student pages. It wraps fetch() so that:
 *   1. every request to this site's /api/ carries the login token (Authorization: Bearer ...);
 *   2. the token sent back by a login or a password change is stored for the session;
 *   3. when the server says the login has ended (401 with code AUTH: expired, password changed,
 *      removed...), the saved sign-in is cleared and the page reloads to the login screen with a note.
 * A wrong password at the login screen, or a wrong "current password", is NOT treated as an ended session.
 *
 * The token lives in sessionStorage, so it disappears when the tab is closed.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'resultpro_token';
  var NOTICE_KEY = 'resultpro_notice';
  // The signed-in person each page remembers (the school id is kept: login pages use it).
  var USER_KEYS = ['resultpro_officer', 'resultpro_teacher', 'resultpro_student_session'];

  var nativeFetch = window.fetch.bind(window);
  var ending = false;

  function safe(fn) { try { return fn(); } catch (e) { return null; } }
  function getToken() { return safe(function () { return sessionStorage.getItem(TOKEN_KEY); }); }
  function clear() { safe(function () { sessionStorage.removeItem(TOKEN_KEY); }); }

  function sitePath(url) {
    return safe(function () {
      var u = new URL(url, window.location.href);
      return u.origin === window.location.origin ? u.pathname : null;
    });
  }

  function sessionEnded() {
    if (ending) return;
    ending = true;
    clear();
    USER_KEYS.forEach(function (k) { safe(function () { sessionStorage.removeItem(k); }); });
    safe(function () { sessionStorage.setItem(NOTICE_KEY, 'Your session has ended. Please log in again.'); });
    window.location.reload();
  }

  window.fetch = function (input, init) {
    var path = typeof input === 'string' ? sitePath(input) : null;
    var isApi = !!path && path.indexOf('/api/') === 0;

    if (isApi) {
      var token = getToken();
      if (token) {
        init = Object.assign({}, init || {});
        var headers = new Headers(init.headers || {});
        if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
        init.headers = headers;
      }
    }

    return nativeFetch(input, init).then(function (res) {
      if (!isApi) return res;

      // A login or a password change returns a new token: keep it before the page carries on.
      if (res.ok && /\/(login|change-password)$/.test(path)) {
        return res.clone().json().then(function (data) {
          if (data && data.token) safe(function () { sessionStorage.setItem(TOKEN_KEY, data.token); });
          return res;
        }, function () { return res; });
      }

      if (res.status === 401 && !/\/login$/.test(path)) {
        res.clone().json().then(function (data) {
          if (data && data.code === 'AUTH') sessionEnded();
        }, function () {});
      }
      return res;
    });
  };

  // After the reload, tell the person why they are back at the login screen.
  document.addEventListener('DOMContentLoaded', function () {
    var message = safe(function () { return sessionStorage.getItem(NOTICE_KEY); });
    if (!message) return;
    safe(function () { sessionStorage.removeItem(NOTICE_KEY); });
    var bar = document.createElement('div');
    bar.setAttribute('role', 'alert');
    bar.textContent = message;
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;padding:12px 16px;text-align:center;' +
      'background:#fff4d1;color:#5c3f00;font:700 14px system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.15);cursor:pointer';
    bar.onclick = function () { bar.remove(); };
    document.body.appendChild(bar);
    setTimeout(function () { bar.remove(); }, 9000);
  });

  window.ResultProAuth = { clear: clear, token: getToken };
})();
