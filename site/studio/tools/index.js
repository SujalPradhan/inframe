// Tool registry. Two orders matter and they are different:
//  - DOCK: what people see, left to right (and keys 1-9, 0, -, =). Most fun / easiest first.
//  - CHAIN: the order the engine runs each tool's render() pass. Geometry first (it moves pixels
//    around), then time edits (they read the frame/history), portals, optical looks and lights,
//    weather and neon on top, the lens loupe last so it magnifies everything below it.
import parallax from './parallax.js';
import popout from './popout.js';
import liquify from './liquify.js';
import timewarp from './timewarp.js';
import freeze from './freeze.js';
import erase from './erase.js';
import clone from './clone.js';
import portal from './portal.js';
import focus from './focus.js';
import slice from './slice.js';
import light from './light.js';
import grade from './grade.js';
import weather from './weather.js';
import neon from './neon.js';
import lens from './lens.js';

const ALL = { parallax, popout, liquify, timewarp, freeze, erase, clone, portal, focus, slice, light, grade, weather, neon, lens };

export const DOCK_ORDER = [
  'freeze', 'erase', 'clone', 'popout', 'light', 'grade', 'weather', 'neon',
  'portal', 'timewarp', 'parallax', 'focus', 'slice', 'liquify', 'lens',
];
export const CHAIN_ORDER = [
  'parallax', 'popout', 'liquify',
  'timewarp', 'freeze', 'erase', 'clone',
  'portal',
  'focus', 'slice', 'light', 'grade', 'weather', 'neon',
  'lens',
];

const pick = (ids) => ids.map((id) => ALL[id]).filter((m) => m && typeof m.create === 'function');
/** tool modules in dock order */
export const dock = pick(DOCK_ORDER);
/** tool modules in pass-chain order (add them to the engine in this order) */
export const chain = pick(CHAIN_ORDER);
export const tools = dock;
export default dock;
