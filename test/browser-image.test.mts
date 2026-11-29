import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { test } from 'node:test';
import vm from 'node:vm';
import { coreSource } from './headless.mts';

interface BrowserImageHost {
  grantLocalImageAccess(kind: 'file'): Promise<boolean>;
  loadLocalImage(path: string): Promise<{ error?: string }>;
}

function browserImageHost() {
  let selected: File;
  const decoded: string[] = [];
  class Picker extends EventTarget {
    files = [selected];
    showPicker() { this.dispatchEvent(new Event('change')); }
    remove() {}
  }
  const sandbox = vm.createContext({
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
  return { decoded, async load(file: File) {
    selected = file;
    assert.equal(await host.grantLocalImageAccess('file'), true);
    return (await host.loadLocalImage(file.name)).error;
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
