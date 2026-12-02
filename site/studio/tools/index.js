// Tool registry: ordered list of tool modules (order = dock order = pass-chain order).
import freeze from './freeze.js';
import erase from './erase.js';

export const tools = [freeze, erase];
export default tools;
