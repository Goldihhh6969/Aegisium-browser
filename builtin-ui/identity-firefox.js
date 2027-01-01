'use strict';

// Registered dynamically by the background worker only while the user has
// selected the "Firefox" browser identity mode. Runs in the MAIN world at
// document_start so feature detection sees a consistent Firefox identity.
(() => {
  const platform =
    (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  let token = 'X11; Linux x86_64';
  if (/win/i.test(platform)) token = 'Windows NT 10.0; Win64; x64';
  else if (/mac/i.test(platform)) token = 'Macintosh; Intel Mac OS X 10.15';

  const version = '128.0';
  const userAgent = `Mozilla/5.0 (${token}; rv:${version}) Gecko/20100101 Firefox/${version}`;

  function override(name, value) {
    try {
      Object.defineProperty(Navigator.prototype, name, {
        configurable: true,
        enumerable: true,
        get: () => value,
      });
    } catch (_) {
      // Some engines may not allow overriding a given property.
    }
  }

  override('userAgent', userAgent);
  override('appVersion', `5.0 (${token})`);
  override('appName', 'Netscape');
  override('appCodeName', 'Mozilla');
  override('platform', token.startsWith('Windows') ? 'Win32' : token.startsWith('Macintosh') ? 'MacIntel' : 'Linux x86_64');
  override('vendor', '');
  override('vendorSub', '');
  override('product', 'Gecko');
  override('productSub', '20100101');
  override('oscpu', token);
  try {
    Object.defineProperty(Navigator.prototype, 'userAgentData', {
      configurable: true,
      enumerable: true,
      get: () => undefined,
    });
  } catch (_) {
    // ignore
  }
})();


