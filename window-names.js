// Fixed session names per tmux window.
//   mesh.local.json: "windowNames": { "<tmux session>:<window name>": "<fixed session name>" }   (QA: MESH_WINDOW_NAMES_JSON)
// A session that a script starts under a name and that is /clear-ed before every job gets a new auto title each time,
// so everything keyed on its name (refresh mode, model, working hours, launch flags) stopped applying and every new title
// looked like another session. A session whose terminal sits in a mapped window is shown under the mapped name.
function load() {
  try {
    const j = process.env.MESH_WINDOW_NAMES_JSON ? JSON.parse(process.env.MESH_WINDOW_NAMES_JSON) : require('./mesh-name').windowNames;
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}
// pane: { title: "<tmux session>:<window name>" } (tmux-panes.js). Returns true when the session was renamed.
function apply(s, pane, map = load()) {
  const fixed = pane && map[pane.title];
  if (!fixed || typeof fixed !== 'string' || s.name === fixed) return false;
  s.titleWas = s.name; s.name = fixed; s.auto = false;
  return true;
}
module.exports = { load, apply };
