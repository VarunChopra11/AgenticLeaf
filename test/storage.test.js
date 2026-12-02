process.on('beforeExit', (code) => process.exit(code || 0));

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ProjectStore = require('../src/core/storage/project-store');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const testBaseDir = path.join(__dirname, '../data/test_storage_run');

test('ProjectStore - lifecycle: create, read, write, patch, diff, checkpoint, export', async () => {
  if (fs.existsSync(testBaseDir)) {
    fs.rmSync(testBaseDir, { recursive: true, force: true });
  }
  const store = new ProjectStore(testBaseDir);

  // 1. Create project
  const project = await store.createProject({
    id: 'test-p1',
    name: 'Research Paper',
    compiler: 'tectonic',
    rootResourcePath: 'main.tex',
    initialFiles: {
      'main.tex': '\\documentclass{article}\n\\begin{document}\nTitle: Alpha\n\\end{document}\n'
    }
  });
  assert.strictEqual(project.id, 'test-p1');
  assert.strictEqual(project.name, 'Research Paper');

  // 2. Read file
  const content = await store.readFile('test-p1', 'main.tex');
  assert.match(content, /Title: Alpha/);

  // 3. Patch file
  await store.patchFile('test-p1', 'main.tex', 'Title: Alpha', 'Title: Beta', false, 'feat: rename title to Beta');
  const patched = await store.readFile('test-p1', 'main.tex');
  assert.match(patched, /Title: Beta/);

  // 4. Inspect git diff
  const diff = await store.getDiff('test-p1');
  assert.match(diff, /-Title: Alpha/);
  assert.match(diff, /\+Title: Beta/);

  // 5. Create Checkpoint
  const cp = await store.createCheckpoint('test-p1', 'original');
  assert.strictEqual(cp.checkpoint, 'original');

  // 6. Write additional file
  await store.writeFile('test-p1', 'chapters/intro.tex', 'Introduction text', 'feat: add intro');
  const files = await store.listFiles('test-p1');
  const filePaths = files.map(f => f.path);
  assert.ok(filePaths.includes('main.tex'));
  assert.ok(filePaths.includes(path.normalize('chapters/intro.tex')));

  // 7. Export ZIP
  const zipPath = path.join(testBaseDir, 'test-p1.zip');
  const exportRes = await store.exportZip('test-p1', zipPath);
  assert.ok(fs.existsSync(zipPath));
  assert.ok(exportRes.bytes > 0);

  // 8. Delete project
  const deleted = await store.deleteProject('test-p1');
  assert.strictEqual(deleted, true);
  assert.strictEqual(fs.existsSync(store.getProjectDir('test-p1')), false);
});

function createCustomZip(zipPath, entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const dataBuf = Buffer.from(entry.content, 'utf-8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc >>> 0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc >>> 0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(zipPath, Buffer.concat([...localChunks, centralDir, eocd]));
}

test('ProjectStore - rejects Zip Slip traversal and protected .git entries without partial extraction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticleaf-zipslip-'));
  const store = new ProjectStore(path.join(tmpDir, 'projects'));

  try {
    await store.createProject({ id: 'zip-sec-proj' });

    const maliciousZip = path.join(tmpDir, 'malicious.zip');
    await createCustomZip(maliciousZip, [
      { name: 'legit.tex', content: 'should not be extracted due to pass-1 validation' },
      { name: '../../escaped.txt', content: 'pwned' }
    ]);

    await assert.rejects(
      () => store.importZip('zip-sec-proj', maliciousZip),
      /traversal|boundary|violation/i
    );

    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'escaped.txt')), false);
    assert.strictEqual(fs.existsSync(path.join(store.getProjectDir('zip-sec-proj'), 'legit.tex')), false);

    // Also block .git overwrite inside archive
    const gitZip = path.join(tmpDir, 'git-hook.zip');
    await createCustomZip(gitZip, [
      { name: '.git/hooks/pre-commit', content: '#!/bin/sh\necho pwn' }
    ]);

    await assert.rejects(
      () => store.importZip('zip-sec-proj', gitZip),
      /protected path|security/i
    );

    // Valid zip import still succeeds
    const validZip = path.join(tmpDir, 'valid.zip');
    await createCustomZip(validZip, [
      { name: 'chapters/intro.tex', content: 'Valid chapter content' }
    ]);
    const res = await store.importZip('zip-sec-proj', validZip);
    assert.strictEqual(res.success, true);
    const content = await store.readFile('zip-sec-proj', 'chapters/intro.tex');
    assert.strictEqual(content, 'Valid chapter content');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProjectStore - serializes concurrent writes and patches on the same project without git lock races', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticleaf-conc-'));
  const store = new ProjectStore(tmpDir);

  try {
    await store.createProject({
      id: 'concurrent-proj',
      initialFiles: { 'main.tex': 'base-0\n' }
    });

    // Launch 10 concurrent writes + patches on the same project
    const ops = [];
    for (let i = 0; i < 8; i++) {
      ops.push(store.writeFile('concurrent-proj', `section_${i}.tex`, `Content ${i}`, `feat: add section ${i}`));
    }
    ops.push(store.patchFile('concurrent-proj', 'main.tex', 'base-0', 'base-1', false, 'patch: update base'));

    const results = await Promise.all(ops);
    assert.strictEqual(results.length, 9);
    assert.ok(results.every(r => r.success === true));

    for (let i = 0; i < 8; i++) {
      const content = await store.readFile('concurrent-proj', `section_${i}.tex`);
      assert.strictEqual(content, `Content ${i}`);
    }
    const mainContent = await store.readFile('concurrent-proj', 'main.tex');
    assert.strictEqual(mainContent, 'base-1\n');

    const meta = await store.getProject('concurrent-proj');
    assert.strictEqual(meta.id, 'concurrent-proj');
    assert.strictEqual(meta.files.length, 9);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProjectStore - respects AGENTICLEAF_DATA_DIR environment variable', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticleaf-envdir-'));
  const prev = process.env.AGENTICLEAF_DATA_DIR;
  process.env.AGENTICLEAF_DATA_DIR = tmpDir;
  try {
    const store = new ProjectStore();
    assert.strictEqual(store.baseDir, path.resolve(tmpDir));
  } finally {
    if (prev === undefined) {
      delete process.env.AGENTICLEAF_DATA_DIR;
    } else {
      process.env.AGENTICLEAF_DATA_DIR = prev;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
