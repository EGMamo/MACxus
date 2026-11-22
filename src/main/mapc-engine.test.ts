import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lstat } from 'node:fs/promises';
import { findMaPCEngine, linkMaPCVideo, mapcVideoDownloadRoot, mapcVideoStatus, prepareMaPCAdapter } from './mapc-engine.js';
import { prepareMacRunner } from './mac-engine.js';

async function touch(file: string) { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, ''); }

async function fakeMaPC(engines: Record<string, string[]>, active = '2.0.2', withD3DMetal = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mapc-'));
  await writeFile(path.join(root, 'Settings.json'), JSON.stringify({ activeEngineVersion: active }));
  if (withD3DMetal) {
    for (const file of ['external/D3DMetal.framework/D3DMetal', 'external/libd3dshared.dylib', 'x86_64-windows/d3d12.dll', 'x86_64-windows/dxgi.dll']) await touch(path.join(root, 'D3DMetal', file));
    await writeFile(path.join(root, 'D3DMetal', 'D3DMETAL.json'), JSON.stringify({ version: '4.0b3' }));
  }
  for (const [version, backends] of Object.entries(engines)) {
    const dir = path.join(root, 'Engines', version);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'ENGINE.json'), JSON.stringify({ version, wineVersion: `wine for ${version}`, backends }));
    for (const file of ['bin/wine', 'bin/wineserver', 'lib/wine/x86_64-windows/kernelbase.dll', 'lib/wine/x86_64-unix/ntdll.so', 'lib/external/D3DMetal.framework/D3DMetal']) await touch(path.join(dir, 'wine', file));
  }
  return root;
}

describe('MaPC engine', () => {
  it('picks the active D3DMetal engine and ignores DXVK-only engines', async () => {
    const root = await fakeMaPC({ '1.0.1': ['dxvk'], '2.0.2': ['d3dMetal', 'dxmt'] });
    const engine = await findMaPCEngine(root);
    expect(engine).toMatchObject({ version: '2.0.2', d3dmetalVersion: '4.0b3', wineRoot: path.join(root, 'Engines/2.0.2/wine') });
  });

  it('is unavailable without D3DMetal or a D3DMetal engine', async () => {
    expect(await findMaPCEngine(await fakeMaPC({ '2.0.2': ['d3dMetal'] }, '2.0.2', false))).toBeUndefined();
    expect(await findMaPCEngine(await fakeMaPC({ '1.0.1': ['dxvk'] }, '1.0.1'))).toBeUndefined();
  });

  it('builds a symlink adapter outside MaPC and is idempotent', async () => {
    const engine = (await findMaPCEngine(await fakeMaPC({ '2.0.2': ['d3dMetal'] })))!;
    const data = await mkdtemp(path.join(os.tmpdir(), 'macxus-'));
    await prepareMaPCAdapter(engine, data);
    const adapter = await prepareMaPCAdapter(engine, data);
    expect(adapter.engineRoot.startsWith(data)).toBe(true);
    expect(await readlink(path.join(adapter.engineRoot, 'engine'))).toBe(engine.wineRoot);
    expect(await readlink(path.join(adapter.appleGptkRoot, 'wine'))).toBe(engine.d3dmetalDir);
    expect(adapter.bottlesRoot).toBe(path.join(data, 'bottles-mapc'));
  });

  it('prepares the runner without CrossOver and without engine overrides', async () => {
    const engine = (await findMaPCEngine(await fakeMaPC({ '2.0.2': ['d3dMetal'] })))!;
    const data = await mkdtemp(path.join(os.tmpdir(), 'macxus-'));
    const calls: unknown[][] = [];
    const frameworks: string[] = [];
    const result = await prepareMacRunner({ setting: 'mapc', storeId: undefined, dataRoot: data, runtimeDllDir: data, log: () => undefined }, {
      findCrossOver: async () => undefined,
      highballInstalled: () => undefined,
      findMaPC: async () => engine,
      mapcVideo: async (_data, version) => { frameworks.push(version); return { source: 'system', libav: true }; },
      mapcRuntimeDlls: async () => '/bundled/mapc',
      prepareCrossOver: async () => { throw Error('CrossOver must not be used'); },
      prepareHighball: async (...args) => { calls.push(args); return { command: 'runner', compatibilityDataPath: 'prefix' }; },
      profiles: async () => ({}),
    });
    expect(result.engine).toBe('mapc');
    expect(calls[0][2]).toBe(path.join(engine.wineRoot, 'lib'));
    expect(calls[0][5]).toMatchObject({ CX_ACTIVE_GRAPHICS_BACKEND: 'd3dmetal' });
    expect(calls[0][7]).toBeUndefined();
    expect(frameworks).toEqual(['2.0.2']);
    expect((calls[0][4] as { bundledDir?: string }).bundledDir).toBe('/bundled/mapc');
  });

  it('ships a MaPC DLL set whose files match its manifest', async () => {
    const dir = path.join(process.cwd(), 'assets', 'mac-runtime-dlls-mapc');
    const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as { runtime: string; sha256: Record<string, string> };
    const generic = JSON.parse(await readFile(path.join(process.cwd(), 'assets', 'mac-runtime-dlls', 'manifest.json'), 'utf8')) as { runtime: string; sha256: Record<string, string> };
    expect(manifest.runtime).toBe(generic.runtime);
    expect(Object.keys(manifest.sha256).sort()).toEqual(Object.keys(generic.sha256).sort());
    for (const [name, sha] of Object.entries(manifest.sha256)) {
      expect(createHash('sha256').update(await readFile(path.join(dir, name))).digest('hex')).toBe(sha);
    }
  });

  describe('video libraries', () => {
    async function gstreamer(root: string, libav = true) {
      await touch(path.join(root, 'GStreamer.framework/Versions/1.0/lib/libgstreamer-1.0.0.dylib'));
      if (libav) await touch(path.join(root, 'GStreamer.framework/Versions/1.0/lib/gstreamer-1.0/libgstlibav.dylib'));
    }

    it('prefers the official GStreamer that MaPC uses and never downloads', async () => {
      const data = await mkdtemp(path.join(os.tmpdir(), 'macxus-'));
      const system = await mkdtemp(path.join(os.tmpdir(), 'frameworks-'));
      await gstreamer(system, false);
      await gstreamer(path.join(mapcVideoDownloadRoot(data, '2.0.2'), 'frameworks'));
      expect(await linkMaPCVideo(data, '2.0.2', system)).toEqual({ source: 'system', libav: false });
      expect(await readlink(path.join(data, 'engines/mapc/2.0.2/frameworks'))).toBe(system);
    });

    it('falls back to the MACxus copy, migrating an earlier frameworks folder', async () => {
      const data = await mkdtemp(path.join(os.tmpdir(), 'macxus-'));
      const none = path.join(data, 'no-system');
      await gstreamer(path.join(data, 'engines/mapc/2.0.2/frameworks'));
      expect(await linkMaPCVideo(data, '2.0.2', none)).toEqual({ source: 'macxus', libav: true });
      expect((await lstat(path.join(data, 'engines/mapc/2.0.2/frameworks'))).isSymbolicLink()).toBe(true);
      expect(mapcVideoStatus(data, '2.0.2', none).source).toBe('macxus');
    });

    it('reports missing video libraries without creating a link', async () => {
      const data = await mkdtemp(path.join(os.tmpdir(), 'macxus-'));
      expect(await linkMaPCVideo(data, '2.0.2', path.join(data, 'none'))).toEqual({ source: 'missing', libav: false });
      await expect(lstat(path.join(data, 'engines/mapc/2.0.2/frameworks'))).rejects.toThrow();
    });
  });
});
