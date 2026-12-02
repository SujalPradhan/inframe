// Tool registry: ordered list of tool modules (order = dock order = pass-chain order).
// Every roster id is imported dynamically; a missing or broken module is skipped, so tool
// authors only add their own file (site/studio/tools/<id>.js) and never edit this list.
// Pass-chain order matters: geometry (parallax/liquify/lens) runs early, time edits next,
// additive looks and lights after, overlays like neon/weather/portal late, grade last.
export const ROSTER = [
  'parallax', 'popout', 'liquify', 'timewarp', 'freeze', 'erase', 'clone',
  'portal', 'focus', 'slice', 'light', 'neon', 'weather', 'lens', 'grade',
];
const loaded = await Promise.allSettled(ROSTER.map((id) => import(`./${id}.js`)));
export const tools = loaded
  .map((r, i) => {
    if (r.status === 'fulfilled' && r.value?.default?.create) return r.value.default;
    if (r.status === 'rejected' && !/Failed to fetch|404|Importing a module script failed|error loading dynamically/i.test(String(r.reason)))
      console.warn(`[inframe] tool "${ROSTER[i]}" failed to load:`, r.reason);
    return null;
  })
  .filter(Boolean);
export default tools;
