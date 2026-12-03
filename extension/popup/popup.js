const on = document.getElementById('on');
chrome.storage.local.get({ enabled: true }, (v) => { on.checked = v.enabled; });
on.onchange = () => chrome.storage.local.set({ enabled: on.checked });
