// Page-world half of Inframe Camera. Adds an "Inframe Camera" to the page's camera list. When the call
// picks it, we open the real webcam ourselves, run the Inframe Live engine on it (loaded from the extension
// on demand) and hand the call a canvas track of the edited video instead.
(() => {
  const md = navigator.mediaDevices;
  if (!md || md.__inframe) return;
  md.__inframe = true;
  const ID = 'inframe-camera', LABEL = 'Inframe Camera', GROUP = 'inframe-camera-group';
  const origGUM = md.getUserMedia.bind(md);
  const origEnum = md.enumerateDevices.bind(md);
  const off = () => document.documentElement?.dataset.inframeOff === '1';

  function makeDevice() {
    const proto = (typeof InputDeviceInfo !== 'undefined' ? InputDeviceInfo : MediaDeviceInfo).prototype;
    const d = Object.create(proto);
    const json = { deviceId: ID, kind: 'videoinput', label: LABEL, groupId: GROUP };
    for (const [k, v] of Object.entries(json)) Object.defineProperty(d, k, { value: v, enumerable: true });
    Object.defineProperty(d, 'toJSON', { value: () => ({ ...json }) });
    Object.defineProperty(d, 'getCapabilities', {
      value: () => ({ deviceId: ID, groupId: GROUP, width: { min: 1, max: 1280 }, height: { min: 1, max: 720 }, frameRate: { min: 1, max: 30 }, aspectRatio: { min: 0.5, max: 4 }, facingMode: ['user'], resizeMode: ['none'] }),
    });
    return d;
  }

  md.enumerateDevices = async function enumerateDevices() {
    const list = await origEnum();
    if (off() || !list.some((d) => d.kind === 'videoinput')) return list;
    return [...list, makeDevice()];
  };

  const idOf = (d) => {
    if (d == null) return null;
    if (typeof d === 'string') return d;
    if (Array.isArray(d)) return d;
    return d.exact ?? d.ideal ?? null;
  };
  function wantsInframe(v) {
    if (!v || typeof v !== 'object') return false;
    const id = idOf(v.deviceId);
    return Array.isArray(id) ? id[0] === ID : id === ID;
  }

  let runtimeP = null;
  function loadRuntime() {
    if (!runtimeP) {
      const base = document.documentElement?.dataset.inframeBase;
      if (!base) return Promise.reject(new Error('Inframe Camera: extension base URL missing'));
      runtimeP = import(base + 'runtime/runtime.js').then((m) => m.createRuntime({ base, getUserMedia: origGUM, enumerateDevices: origEnum }));
      runtimeP.catch(() => { runtimeP = null; });
    }
    return runtimeP;
  }

  md.getUserMedia = async function getUserMedia(constraints = {}) {
    if (off() || !wantsInframe(constraints.video)) return origGUM(constraints);
    const rt = await loadRuntime();
    const [videoTrack, audioStream] = await Promise.all([
      rt.acquire(constraints.video),
      constraints.audio ? origGUM({ audio: constraints.audio }) : Promise.resolve(null),
    ]);
    return new MediaStream([videoTrack, ...(audioStream ? audioStream.getAudioTracks() : [])]);
  };

  // some pages still use the legacy callback API
  if (navigator.webkitGetUserMedia) {
    const legacy = navigator.webkitGetUserMedia.bind(navigator);
    navigator.webkitGetUserMedia = (c, ok, bad) => (wantsInframe(c && c.video) ? md.getUserMedia(c).then(ok, bad) : legacy(c, ok, bad));
  }
})();
