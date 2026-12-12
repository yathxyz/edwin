/* User-mediated transfers between the browser editor and device files. */
(function () {
'use strict';
const { Ed, L } = globalThis, files = Ed.host.asyncFiles;
if (!files) return;

async function openDevice(kind: 'file' | 'directory') {
  if (!files!.supportsPicker(kind)) return L.signal('user-error', kind === 'file'
    ? 'This browser cannot open device files through a picker. Use import-device-file, then download-buffer to export.'
    : 'This browser cannot open device folders. Use import-device-file for an individual file.');
  const path = await files!.pick(kind);
  if (path === null) return false;
  return kind === 'file' ? Ed.openLocalFile(path, true) : Ed.callWithEditorIO(L.intern('dired'), [path]);
}
L.CMD('open-device-file', '', '', 'Visit a file selected with the device picker. Use Download or save a copy in Browser files to keep edits.', () => openDevice('file'));
L.CMD('open-device-folder', '', '', 'Open a selected device directory in Dired.', () => openDevice('directory'));

L.CMD('import-device-file', '', '', 'Copy a device file into Browser files and visit the durable copy.', async () => {
  if (navigator.userActivation?.isActive === false) return L.signal('user-error', 'Use a key or tap to open the import picker');
  const input = document.createElement('input');
  input.type = 'file'; input.hidden = true;
  const { promise: picked, resolve } = Promise.withResolvers<File | null>();
  input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
  input.addEventListener('cancel', () => resolve(null), { once: true });
  document.body.append(input);
  let file: File | null;
  try { input.click(); file = await picked; }
  finally { input.remove(); }
  if (!file) return false;
  const path = files.resolve(`/browser/${file.name}`);
  if (await files.entry(path) && !await Ed.yesOrNo(`Replace ${files.label(path)} in Browser files?`)) return false;
  const old = Ed.findLocalFile(path);
  if (old?.modified) return L.signal('file-error', `${files.label(path)} has unsaved edits; not importing over it`);
  await files.write(path, new Uint8Array(await file.arrayBuffer()));
  const buffer = await Ed.openLocalFile(path, true);
  if (old && buffer === old) await L.call('revert-buffer', []);
  Ed.message(`Imported ${files.label(path)} [Browser files]`);
  return false;
});

/* The confirmation click, not a command, macro, timer or window load, starts a download. */
L.CMD('download-buffer', '', '', 'Offer to download the current text buffer to the device.', () => {
  const b = Ed.E.current, owner = Ed.E.frame;
  if (b.fileFormat?.binary || b.directory) return L.signal('user-error', 'This buffer is not an editable text file');
  const doc = owner?.root?.ownerDocument ?? document;
  const dialog = doc.createElement('dialog'), form = doc.createElement('form');
  const title = doc.createElement('p'), save = doc.createElement('button'), cancel = doc.createElement('button');
  const name = (b.file ? Ed.fileLabel(b.file).split('/').pop()! : b.name.replace(/^\*|\*$/g, '') || 'untitled').replace(/[\\/\x00-\x1f]/g, '_');
  title.textContent = `Download ${name}?`;
  dialog.setAttribute('aria-label', 'Download buffer');
  save.textContent = 'Download'; cancel.textContent = 'Cancel';
  dialog.className = 'ed-download'; save.type = 'button'; form.method = 'dialog';
  form.append(title, save, cancel); dialog.append(form); doc.body.append(dialog);
  save.addEventListener('click', event => {
    if (!event.isTrusted || navigator.userActivation?.isActive === false) return;
    try {
      const bytes = EdFileCodec.encode(b.text, b.fileFormat ?? { encoding: 'utf-8', bom: false, eol: 'lf', binary: false });
      const data = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes.slice();
      const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
      const link = doc.createElement('a'); link.href = url; link.download = name; link.hidden = true;
      doc.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) { Ed.reportError(e); Ed.scheduleRender(); }
    dialog.close();
  });
  dialog.addEventListener('close', () => { dialog.remove(); owner?.focus(); }, { once: true });
  dialog.showModal();
  return false;
});
Ed.host.page.addStyle('edwin-browser-file-actions', `
.ed-download { max-width: min(32rem, 85vw); overflow-wrap: anywhere; }
.ed-download button, .ed-prompt-actions button { min-width: 44px; margin-inline-end: .5em; }
.ed-download button { min-height: 44px; }
.ed-prompt-actions { display: inline-flex; gap: .25em; }
.ed-prompt-actions button { font: inherit; cursor: pointer; }
@media (pointer: coarse) { .ed-prompt-actions button { min-height: 44px; } }
`);
})();
