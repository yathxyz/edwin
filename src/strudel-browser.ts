/* Host bridge for (require 'strudel). No executor or player until the module is enabled. */
(function () {
'use strict';
const { Ed, L } = globalThis;
let active: { buffer: EdBuffer; marker: EdMarker } | undefined;

L.D('%strudel-run', 'code live? start', 'Evaluate the Strudel fence in this browser page.', ([code, live, start]: SchemeValue[]) => {
  const player = EdStrudel.create(document), buffer = Ed.E.current;
  const pos = Number(start) - 1;
  let owner = active;
  if (!owner || owner.buffer !== buffer || owner.marker.pos !== pos || owner.marker.dead) {
    if (L.truthy(live) || !navigator.userActivation?.isActive) return false;
    owner?.marker.release();
    owner = active = { buffer, marker: new Ed.Marker(null, null, 'after').set(buffer, pos) };
  }
  const text = L.S.str(code, '%strudel-run');
  void player.run(L.get('strudel-library'), EdStrudel.source(text, EdWidgetParser.scan(text, 'call')), owner, L.truthy(live)).then(status => {
    if (status !== undefined && owner === active) {
      Ed.message(status === 'Playing' ? 'Strudel playing' : status);
      Ed.scheduleRender();
    }
  });
  return true;
});
L.D('%strudel-stop', '', 'Silence Strudel in this browser page.', () => {
  EdStrudel.create(document).stop();
  active?.marker.release(); active = undefined;
  Ed.message('Strudel stopped');
  Ed.scheduleRender();
  return true;
});
})();
