// Isolated-world half of Inframe Camera: tells the page-world script where the extension's files live
// and whether the camera is enabled. The page world cannot call chrome.runtime itself.
(() => {
  const root = document.documentElement;
  if (!root) return;
  root.dataset.inframeBase = chrome.runtime.getURL('');
  const apply = (on) => { if (on === false) root.dataset.inframeOff = '1'; else delete root.dataset.inframeOff; };
  try {
    chrome.storage?.local.get({ enabled: true }, (v) => apply(v.enabled));
    chrome.storage?.onChanged.addListener((ch) => { if (ch.enabled) apply(ch.enabled.newValue); });
  } catch {}
})();
