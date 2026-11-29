import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { test } from 'node:test';
import vm from 'node:vm';
import { coreSource } from './headless.mts';

interface BrowserImageHost {
  grantLocalImageAccess(kind: 'file' | 'directory'): Promise<boolean>;
  loadLocalImage(path: string): Promise<{ error?: string }>;
}

function browserImageHost() {
  let selected: File[];
  const decoded: string[] = [];
  class Picker extends EventTarget {
    files = selected;
    webkitdirectory = false;
    showPicker() { this.dispatchEvent(new Event('change')); }
    remove() {}
  }
  const windowEvents = new EventTarget();
  const sandbox = vm.createContext({
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    document: {
      documentElement: {}, body: { appendChild() {} },
      createElement(tag: string) { assert.equal(tag, 'input'); return new Picker(); },
    },
    createImageBitmap(file: Blob) {
      decoded.push(file.type);
      // These are header fixtures, not full images. Observe the boundary without any codec.
      throw Error('fixture has no pixel data');
    },
  });
  const source = coreSource('host-browser');
  vm.runInContext(source.text, sandbox, { filename: source.filename });
  const host: BrowserImageHost = sandbox.EdHost;
  async function grant(kind: 'file' | 'directory', ...files: File[]) {
    selected = files;
    assert.equal(await host.grantLocalImageAccess(kind), true);
  }
  async function loadPath(path: string) { return (await host.loadLocalImage(path)).error; }
  return { decoded, grant, loadPath, async load(file: File) {
    await grant('file', file);
    return loadPath(file.name);
  } };
}

function png(width: number, height: number) {
  const header = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}
function jpeg(width: number, height: number) {
  // SOI, an APP segment, and SOF with 8-bit precision and one component.
  const header = Buffer.from('ffd8ffe000044a46ffc0000b080000000001011100', 'hex');
  header.writeUInt16BE(height, 13);
  header.writeUInt16BE(width, 15);
  return header;
}

for (const [format, header] of [['png', png], ['jpeg', jpeg]] as const) {
  test(`browser ${format.toUpperCase()} pixel limit is checked before decoding`, async () => {
    const host = browserImageHost();
    const fixture = (width: number) => new File([header(width, 4_000)], `image.${format}`);
    assert.equal(await host.load(fixture(4_001)), 'Image exceeds the 16-megapixel limit');
    assert.deepEqual(host.decoded, []);
    assert.equal(await host.load(fixture(4_000)), 'Cannot decode image');
    assert.deepEqual(host.decoded, [`image/${format}`]);
  });
}

test('browser compressed byte limit is checked before reading a header', async () => {
  class OversizeImage extends File {
    override slice(): never { throw Error('read oversized image'); }
  }
  const host = browserImageHost();
  const file = new OversizeImage([png(1, 1)], 'large.png');
  Object.defineProperty(file, 'size', { value: 16 * 1024 * 1024 + 1 });
  assert.equal(await host.load(file), 'Image exceeds the 16 MiB file limit');
  assert.deepEqual(host.decoded, []);
});

const notGranted = 'Image file not found in the browser grants';

test('browser directory grants only resolve paths relative to the selected root', async () => {
  const host = browserImageHost();
  const file = new File([png(1, 1)], 'image with space.png');
  Object.defineProperty(file, 'webkitRelativePath', { value: 'picked/nested/image with space.png' });
  await host.grant('directory', file);

  for (const path of [
    '/unrelated/picked/nested/image with space.png',
    'C:\\unrelated\\picked\\nested\\image with space.png',
    '\\picked\\nested\\image with space.png',
    'picked/nested/image with space.png',
    'nested/../../nested/image with space.png',
    'nested/%2e%2e/%2e%2e/nested/image with space.png',
    'nested%2fimage with space.png',
  ]) assert.equal(await host.loadPath(path), notGranted, path);
  assert.deepEqual(host.decoded, []);
  assert.equal(await host.loadPath('nested/image with space.png'), 'Cannot decode image');
  assert.equal(await host.loadPath('./nested/placeholder/../image%20with%20space.png'), 'Cannot decode image');
  assert.deepEqual(host.decoded, ['image/png', 'image/png']);
});

test('browser single-file grants require the exact bare filename', async () => {
  const host = browserImageHost();
  await host.grant('file', new File([png(1, 1)], 'my image.png'));

  for (const path of [
    '/elsewhere/my image.png', 'C:\\elsewhere\\my image.png', 'C:my image.png',
    'elsewhere/my image.png', 'elsewhere\\my image.png', './my image.png',
    'elsewhere/../my image.png', 'my%20image.png',
  ]) assert.equal(await host.loadPath(path), notGranted, path);
  assert.deepEqual(host.decoded, []);
  assert.equal(await host.loadPath('my image.png'), 'Cannot decode image');
  await host.grant('file', new File([png(1, 1)], 'literal%20name.png'));
  assert.equal(await host.loadPath('literal%20name.png'), 'Cannot decode image');
  assert.deepEqual(host.decoded, ['image/png', 'image/png']);
});
